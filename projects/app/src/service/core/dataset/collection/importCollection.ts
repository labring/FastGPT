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
import { isDatasetImportFormatError } from '@fastgpt/service/core/dataset/read';
import { isReadFileLimitError } from '@fastgpt/service/worker/readFile/error';
import { decodeMultipartFilename } from '@fastgpt/service/common/s3/filename';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import { buildCollectionCreateAuditLog } from '@fastgpt/service/core/dataset/audit/collection';
import {
  isExpectedBusinessError,
  isServerConfigError,
  UserConfigError
} from '@fastgpt/global/common/error/utils';
import { isApiHttpError } from '@fastgpt/service/common/http/apiError';
import {
  getZodParseErrorInputSource,
  parseApiInput
} from '@fastgpt/service/common/zod/requestParseError';

const logger = getLogger(LogCategories.MODULE.DATASET.COLLECTION);

/**
 * 仅把明确分类的客户端文件错误映射为 400 UserConfigError：
 * 1. 已确认的文件格式/表头/结构校验失败（DatasetImportFormatError）→ 格式提示；
 * 2. 输入超出解析安全预算的主动拒绝（ReadFileLimitError）→ 独立超限提示（不误提示检查格式）；
 * 3. 读取 S3、Worker 调度/超时及解析器内部意外异常 → 保留 500 服务端分类与运维 error 告警，并返回安全通用提示。
 */
const mapStructuredImportParseError = ({
  error,
  invalidKey,
  warnMessage,
  filename
}: {
  error: unknown;
  invalidKey: string;
  warnMessage: string;
  filename: string;
}) => {
  if (isDatasetImportFormatError(error)) {
    logger.warn(warnMessage, { filename, error });
    return new UserConfigError(invalidKey, undefined, { cause: error });
  }
  if (isReadFileLimitError(error)) {
    logger.warn(warnMessage, { filename, error });
    return new UserConfigError(error.message, i18nT('dataset:import_file_limit_exceeded'), {
      cause: error
    });
  }
  if (isExpectedBusinessError(error) || isServerConfigError(error) || isApiHttpError(error)) {
    return error;
  }
  return new Error(i18nT('common:api_error.request_failed'), { cause: error });
};

/**
 * 按错误归属分级记录结构化导入失败：入参 Zod 错误交由响应层静默返回 400，
 * 预期业务与 4xx 客户端错误降级为 info，仅对未预期异常与 5xx 故障打 error。
 */
const logStructuredImportError = (message: string, error: unknown) => {
  if (getZodParseErrorInputSource(error)) {
    return;
  }
  if (
    isExpectedBusinessError(error) ||
    (isApiHttpError(error) && error.statusCode >= 400 && error.statusCode < 500)
  ) {
    logger.info(message, { error });
    return;
  }
  logger.error(message, { error });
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
    }).catch((error) =>
      Promise.reject(
        mapStructuredImportParseError({
          error,
          invalidKey,
          warnMessage: `${isTemplate ? 'Template' : 'Backup'} dataset import file parse failed`,
          filename: prepared.filename
        })
      )
    );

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
    logStructuredImportError(
      `${isTemplate ? 'Template' : 'Backup'} dataset collection create error`,
      error
    );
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
    }).catch((error) =>
      Promise.reject(
        mapStructuredImportParseError({
          error,
          invalidKey,
          warnMessage: `${isTemplate ? 'Template' : 'Backup'} V2 dataset import validation failed`,
          filename: prepared.filename
        })
      )
    );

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
    logStructuredImportError(
      `${isTemplate ? 'Template' : 'Backup'} V2 dataset collection create error`,
      error
    );
    return Promise.reject(error);
  } finally {
    multer.clearDiskTempFiles(filepaths);
  }
};
