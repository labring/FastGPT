import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { authDatasetCollectionCreate } from '@fastgpt/service/support/permission/dataset/auth';
import {
  resolveMemberWriteCheckModeFromAuthType,
  type MemberWriteBarrierCheckMode
} from '@fastgpt/service/support/user/memberWriteBarrier';
import { createCollectionAndInsertData } from '@fastgpt/service/core/dataset/collection/controller';
import { getDatasetModelAuthContext } from '@fastgpt/service/core/dataset/model';
import {
  DatasetCollectionDataProcessModeEnum,
  DatasetCollectionTypeEnum
} from '@fastgpt/global/core/dataset/constants';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { multer } from '@fastgpt/service/common/file/multer';
import { getS3DatasetSource } from '@fastgpt/service/common/s3/sources/dataset';
import {
  CreateAsyncCollectionResponseSchema,
  CreateBackupCollectionFormSchema,
  CreateCollectionWithResultResponseSchema,
  CreateTemplateCollectionFormSchema,
  type CreateAsyncCollectionResponseType,
  type CreateCollectionWithResultResponseType,
  type CreateTemplateCollectionFormType
} from '@fastgpt/global/openapi/core/dataset/collection/createApi';
import { checkDatasetIndexLimit } from '@fastgpt/service/support/permission/teamLimit';
import {
  LEGACY_SYNC_IMPORT_MAX_CHUNKS,
  parseDatasetImportFile,
  validateDatasetImportFile
} from '@fastgpt/service/core/dataset/importFile';
import { decodeMultipartFilename } from '@fastgpt/service/common/s3/filename';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import { buildCollectionCreateAuditLog } from '@fastgpt/service/core/dataset/audit/collection';
import {
  getRegisteredErrorResponseEntry,
  isServerConfigError,
  isUserConfigError
} from '@fastgpt/global/common/error/utils';
import { ApiHttpError, isApiHttpError } from '@fastgpt/service/common/http/apiError';
import { parseHeaderCert } from '@fastgpt/service/support/permission/auth/common';
import {
  getZodParseErrorInputSource,
  parseApiInput
} from '@fastgpt/service/common/zod/requestParseError';

const logger = getLogger(LogCategories.MODULE.DATASET.COLLECTION);

/** 仅跳过最终映射为 HTTP 4xx 的客户端错误，保留 5xx（含未登记普通 UserError）告警日志。 */
const shouldSkipCreateErrorLog = (error: unknown) => {
  if (isServerConfigError(error)) {
    return false;
  }
  if (Boolean(getZodParseErrorInputSource(error)) || isUserConfigError(error)) {
    return true;
  }
  if (isApiHttpError(error)) {
    return error.statusCode >= 400 && error.statusCode < 500;
  }
  const registeredEntry = getRegisteredErrorResponseEntry(error);
  return (
    registeredEntry !== undefined &&
    registeredEntry.httpStatus >= 400 &&
    registeredEntry.httpStatus < 500
  );
};

export type StructuredImportKind = 'template' | 'backup';

type PreparedImportRequest = {
  filepaths: string[];
  filename: string;
  datasetId: string;
  parentId?: string | null;
  tags?: CreateTemplateCollectionFormType['tags'];
  autoIndexes?: boolean;
  teamId: string;
  tmbId: string;
  memberWriteCheckMode: MemberWriteBarrierCheckMode;
  dataset: Awaited<ReturnType<typeof authDatasetCollectionCreate>>['dataset'];
  modelAuthContext: Awaited<ReturnType<typeof getDatasetModelAuthContext>>;
  fileId: string;
  source: Awaited<ReturnType<ReturnType<typeof getS3DatasetSource>['getDatasetFileSource']>>;
};

/** 统一解析模板/备份上传表单、鉴权、入口容量校验并上传至 S3。 */
const prepareStructuredImportRequest = async (
  req: ApiRequestProps,
  kind: StructuredImportKind,
  filepaths: string[]
): Promise<PreparedImportRequest> => {
  if (req.method !== 'POST') {
    throw new ApiHttpError(405, 'Method not allowed');
  }
  const cert = await parseHeaderCert({
    req,
    authToken: true,
    authApiKey: true
  });

  const isTemplate = kind === 'template';
  const result = await multer.resolveFormData({
    request: req,
    maxFileSize: getSystemInstanceConfig().resource.uploadFileMaxSize,
    ...(isTemplate ? { defParamCharset: 'utf8' as const } : {})
  });
  filepaths.push(result.fileMetadata.path);

  const filename = isTemplate
    ? result.fileMetadata.originalname
    : decodeMultipartFilename(result.fileMetadata.originalname);

  const parsedBody = isTemplate
    ? parseApiInput({
        req: { body: result.data },
        bodySchema: CreateTemplateCollectionFormSchema
      }).body
    : {
        ...parseApiInput({
          req: { body: result.data },
          bodySchema: CreateBackupCollectionFormSchema
        }).body,
        autoIndexes: undefined
      };

  const { datasetId, parentId, tags, autoIndexes } = parsedBody;
  const { teamId, tmbId, isRoot, authType, dataset } = await authDatasetCollectionCreate({
    req,
    authToken: true,
    authApiKey: true,
    cert,
    datasetId,
    parentId
  });
  const modelAuthContext = await getDatasetModelAuthContext({
    dataset,
    teamId,
    tmbId,
    isRoot
  });

  // 上传至 S3 前先校验基础容量与积分，额度耗尽时尽早拒绝。
  await checkDatasetIndexLimit({
    teamId,
    insertLen: 1
  });

  const datasetSource = getS3DatasetSource();
  // 上传已写入 3h 兜底 TTL，仅在集合创建事务内移除；解析或持久化失败时不主动删 S3，由 TTL 回收并避免误删已提交文件。
  const fileId = await datasetSource.upload({
    datasetId: dataset._id,
    stream: result.getReadStream(),
    size: result.fileMetadata.size,
    filename
  });
  // 上传完成后解析只依赖 S3 source，本地临时文件不进入等待队列。
  multer.clearDiskTempFiles([...filepaths]);
  filepaths.length = 0;

  const source = await datasetSource.getDatasetFileSource({
    fileId,
    datasetId: String(dataset._id)
  });

  return {
    filepaths,
    filename,
    datasetId,
    parentId,
    tags,
    autoIndexes,
    teamId,
    tmbId,
    memberWriteCheckMode: resolveMemberWriteCheckModeFromAuthType(authType),
    dataset,
    modelAuthContext,
    fileId,
    source
  };
};

/**
 * 已弃用的同步模板/备份导入（V1）：单事务同步落库并返回 `{ collectionId, results: { insertLen } }`，
 * 限制最多 50,000 条分块以防止超大单事务击穿 MongoDB。
 */
export const handleLegacySyncDatasetImport = async (
  req: ApiRequestProps,
  kind: StructuredImportKind
): Promise<CreateCollectionWithResultResponseType> => {
  const filepaths: string[] = [];
  const isTemplate = kind === 'template';
  const invalidKey = isTemplate
    ? i18nT('dataset:template_file_invalid')
    : i18nT('dataset:backup_template_invalid');

  try {
    const prepared = await prepareStructuredImportRequest(req, kind, filepaths);
    const importData = await parseDatasetImportFile({
      teamId: prepared.teamId,
      tmbId: prepared.tmbId,
      source: prepared.source,
      filename: prepared.filename
    }).catch((error) => {
      logger.warn(`${isTemplate ? 'Template' : 'Backup'} dataset import file parse failed`, {
        filename: prepared.filename,
        error
      });
      return Promise.reject(invalidKey);
    });

    const collectionType = DatasetCollectionTypeEnum.file;
    const collectionResult = await createCollectionAndInsertData({
      dataset: prepared.dataset,
      ...importData,
      modelAuthContext: prepared.modelAuthContext,
      memberWriteCheckMode: prepared.memberWriteCheckMode,
      backupParse: true,
      maxChunks: LEGACY_SYNC_IMPORT_MAX_CHUNKS,
      createCollectionParams: {
        teamId: prepared.teamId,
        tmbId: prepared.tmbId,
        datasetId: prepared.dataset._id,
        parentId: prepared.parentId,
        name: prepared.filename,
        type: collectionType,
        fileId: prepared.fileId,
        trainingType: isTemplate
          ? DatasetCollectionDataProcessModeEnum.template
          : DatasetCollectionDataProcessModeEnum.backup,
        ...(isTemplate ? { autoIndexes: prepared.autoIndexes } : {}),
        tags: prepared.tags
      }
    });

    void addAuditLog(
      await buildCollectionCreateAuditLog({
        teamId: prepared.teamId,
        tmbId: prepared.tmbId,
        dataset: prepared.dataset,
        collection: {
          _id: collectionResult.collectionId,
          name: prepared.filename,
          type: collectionType,
          parentId: prepared.parentId
        }
      })
    );

    return CreateCollectionWithResultResponseSchema.parse(collectionResult);
  } catch (error) {
    if (!shouldSkipCreateErrorLog(error)) {
      logger.error(`${isTemplate ? 'Template' : 'Backup'} dataset collection create error`, {
        error
      });
    }
    return Promise.reject(error);
  } finally {
    multer.clearDiskTempFiles(filepaths);
  }
};

/**
 * 异步模板/备份导入（V2）：
 * 仅在请求内完成 S3 上传、格式/表头校验与按用户剩余容量估算，随后立即创建集合并投递解析队列，
 * 仅返回 `{ collectionId }`，后续由 Worker 走独立暂存表分页落库与搬运转正，支持超大规模文件导入。
 */
export const handleAsyncDatasetImportV2 = async (
  req: ApiRequestProps,
  kind: StructuredImportKind
): Promise<CreateAsyncCollectionResponseType> => {
  const filepaths: string[] = [];
  const isTemplate = kind === 'template';
  const invalidKey = isTemplate
    ? i18nT('dataset:template_file_invalid')
    : i18nT('dataset:backup_template_invalid');

  try {
    const prepared = await prepareStructuredImportRequest(req, kind, filepaths);
    const { chunkCount } = await validateDatasetImportFile({
      teamId: prepared.teamId,
      tmbId: prepared.tmbId,
      source: prepared.source,
      filename: prepared.filename
    }).catch((error) => {
      logger.warn(`${isTemplate ? 'Template' : 'Backup'} V2 dataset import validation failed`, {
        filename: prepared.filename,
        error
      });
      return Promise.reject(invalidKey);
    });

    const collectionType = DatasetCollectionTypeEnum.file;
    const collectionResult = await createCollectionAndInsertData({
      dataset: prepared.dataset,
      modelAuthContext: prepared.modelAuthContext,
      memberWriteCheckMode: prepared.memberWriteCheckMode,
      estimatedChunkCount: chunkCount,
      createCollectionParams: {
        teamId: prepared.teamId,
        tmbId: prepared.tmbId,
        datasetId: prepared.dataset._id,
        parentId: prepared.parentId,
        name: prepared.filename,
        type: collectionType,
        fileId: prepared.fileId,
        trainingType: isTemplate
          ? DatasetCollectionDataProcessModeEnum.template
          : DatasetCollectionDataProcessModeEnum.backup,
        ...(isTemplate ? { autoIndexes: prepared.autoIndexes } : {}),
        tags: prepared.tags
      }
    });

    void addAuditLog(
      await buildCollectionCreateAuditLog({
        teamId: prepared.teamId,
        tmbId: prepared.tmbId,
        dataset: prepared.dataset,
        collection: {
          _id: collectionResult.collectionId,
          name: prepared.filename,
          type: collectionType,
          parentId: prepared.parentId
        }
      })
    );

    return CreateAsyncCollectionResponseSchema.parse({
      collectionId: collectionResult.collectionId
    });
  } catch (error) {
    if (!shouldSkipCreateErrorLog(error)) {
      logger.error(`${isTemplate ? 'Template' : 'Backup'} V2 dataset collection create error`, {
        error
      });
    }
    return Promise.reject(error);
  } finally {
    multer.clearDiskTempFiles(filepaths);
  }
};
