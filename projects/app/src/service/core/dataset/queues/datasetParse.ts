import { isProVersion } from '@fastgpt/service/common/system/constants';
import { getS3DatasetSource } from '@fastgpt/service/common/s3/sources/dataset';
import { getVectorCount } from '@fastgpt/service/common/vectorDB/controller';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import {
  assertDatasetMediaModelAvailable,
  getDatasetModelReference
} from '@fastgpt/service/core/dataset/model';

/* Dataset collection source parse, not max size. */

import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { getModelReferenceValue, isEmptyModelValue } from '@fastgpt/global/core/ai/model/reference';
import {
  DatasetCollectionDataProcessModeEnum,
  DatasetCollectionTypeEnum,
  DatasetSourceReadTypeEnum,
  ParagraphChunkAIModeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import { DatasetDataIndexTypeEnum } from '@fastgpt/global/core/dataset/data/constants';
import { getLLMMaxChunkSize } from '@fastgpt/global/core/dataset/training/utils';
import type {
  DatasetCollectionParsePayload,
  DatasetCollectionSchemaType,
  DatasetEntityType
} from '@fastgpt/global/core/dataset/type';
import type { DatasetCollectionSystemPageInfo } from '@fastgpt/global/core/dataset/pageRange';
import { parseRawTextCache } from '@fastgpt/service/common/s3/sources/rawText/envelope';
import { isMediaCollectionType, predictDataLimitLength } from '@fastgpt/global/core/dataset/utils';
import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { getTrainingModeByCollection } from '@fastgpt/service/core/dataset/collection/utils';
import { parseDatasetMediaCollection } from '@fastgpt/service/core/dataset/mediaParse';
import { rawText2Chunks, readDatasetSourceRawText } from '@fastgpt/service/core/dataset/read';
import { getDatasetImageIndexCapability } from '@fastgpt/service/core/dataset/utils';
import { checkDatasetIndexLimit } from '@fastgpt/service/support/permission/teamLimit';
import type { pushLLMTrainingUsage } from '@fastgpt/service/support/wallet/usage/controller';
import { postCreateParagraphTitle } from '@fastgpt/service/thirdProvider/fastgptPro/api';
import { getDatasetIultmzhFileParseConfig } from '@fastgpt/service/thirdProvider/sangfor/parseConfig';

const logger = getLogger(LogCategories.MODULE.DATASET.FILE_PARSE);

/** 自动 AI 分段失败回退原文；强制模式的错误由解析任务重试，成功用量由调用方记账。 */
const requestLLMPargraph = async ({
  rawText,
  modelId,
  teamId,
  billId,
  paragraphChunkAIMode
}: {
  rawText: string;
  modelId?: string;
  teamId: string;
  billId: string;
  paragraphChunkAIMode?: ParagraphChunkAIModeEnum;
}) => {
  if (
    !isProVersion() ||
    !paragraphChunkAIMode ||
    paragraphChunkAIMode === ParagraphChunkAIModeEnum.forbid
  ) {
    return {
      resultText: rawText,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0
    };
  }

  if (paragraphChunkAIMode === ParagraphChunkAIModeEnum.auto) {
    // Check if the text contains Markdown header structure
    const hasMarkdownHeaders = /^(#+)\s/m.test(rawText);
    const hasMultipleHeaders = (rawText.match(/^(#+)\s/gm) || []).length > 1;

    const isMarkdown = hasMarkdownHeaders && hasMultipleHeaders;

    if (isMarkdown) {
      return {
        resultText: rawText,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0
      };
    }
  }

  try {
    return await postCreateParagraphTitle({ rawText, modelId, teamId, billId });
  } catch (error) {
    if (paragraphChunkAIMode !== ParagraphChunkAIModeEnum.auto) throw error;
    // 自动分段只是增强能力，失败时保留原文，不伪造成功用量。
    logger.warn('Automatic AI paragraph skipped after failure', { teamId, modelId, billId, error });
    return {
      resultText: rawText,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0
    };
  }
};

/**
 * 识别会让解析任务必须暂停的团队额度错误，返回值供调用方区分日志级别与提示文案。
 *
 * 枚举值收敛在函数内部，调用方不需要（也不应该）自己传错误码。
 * 同时兼容两种抛出形态：`checkDatasetIndexLimit` 直接 `Promise.reject(枚举值)`，
 * 经上层包装后则可能是 `Error.message`。
 */
export const getDatasetParseQuotaErrorCode = (err: unknown): TeamErrEnum | undefined => {
  const code = err instanceof Error ? err.message : err;

  if (code === TeamErrEnum.datasetSizeNotEnough) return TeamErrEnum.datasetSizeNotEnough;
  if (code === TeamErrEnum.aiPointsNotEnough) return TeamErrEnum.aiPointsNotEnough;
  return undefined;
};

/**
 * 读取集合来源并分块，返回需要在提交后记账的增强用量。
 */
export const prepareDatasetCollectionParse = async ({
  collection,
  dataset,
  teamId,
  tmbId,
  usageId,
  parseState
}: {
  collection: DatasetCollectionSchemaType;
  dataset: DatasetEntityType;
  teamId: string;
  tmbId: string;
  usageId: string;
  parseState?: DatasetCollectionParsePayload;
}) => {
  // 解析阶段只严格校验向量模型；辅助模型仅取分块元数据，不校验启用或可调用状态。
  const modelHandle = await getTeamModelHandle({ teamId });
  const embeddingModelData = modelHandle.getModelData(
    getDatasetModelReference(dataset, 'embedding'),
    { type: 'embedding' }
  );
  const agentModelData = modelHandle.findModelData(getDatasetModelReference(dataset, 'agent'), {
    type: 'llm'
  });
  const vlmModelData = modelHandle.findModelData(getDatasetModelReference(dataset, 'vlm'), {
    type: 'llm',
    vision: true
  });
  const vlmModelConfigured = !isEmptyModelValue(
    getModelReferenceValue({ modelId: dataset.vlmModelId, model: dataset.vlmModel })
  );

  // 音视频集合独立走多模态语义解析通道，跳过文档读取、AI 分段与固定窗口切分。
  if (isMediaCollectionType(collection.type)) {
    const mediaType = collection.type === DatasetCollectionTypeEnum.audio ? 'audio' : 'video';
    // 严格一对一路由：音频仅调用 audioModelId，视频仅调用 videoModelId，不做跨槽位回退。
    const mediaModelData = await assertDatasetMediaModelAvailable({
      dataset,
      mediaType,
      modelHandle,
      nonRetryable: true
    });
    if (!collection.fileId) {
      return Promise.reject('fileId is missing');
    }

    const { trainingData, rawTextLength, hashRawText, mediaParseUsage, mediaParseCache } =
      await parseDatasetMediaCollection({
        mediaType,
        fileId: String(collection.fileId),
        datasetId: String(dataset._id),
        collectionName: collection.name,
        model: mediaModelData,
        teamId,
        usageId
      });

    // 方案 B 每个语义章节产出 1 条默认索引 + 1 条摘要/关键词补充索引，按 2N 精确预检容量。
    await checkDatasetIndexLimit({
      teamId,
      insertLen: trainingData.reduce((sum, item) => sum + 1 + item.indexes.length, 0)
    });

    const normalizedTrainingData: Array<{
      q: string;
      a: string;
      indexes?: Array<{ type: DatasetDataIndexTypeEnum; text: string }>;
      metadata?: Record<string, any>;
      chunkIndex: number;
    }> = trainingData;

    return {
      collectionUpdate: {
        name: undefined as string | undefined,
        rawTextLength,
        hashRawText
      },
      trainingMode: TrainingModeEnum.index,
      existingCollectionVectorCount: 0,
      streamCsvRawText: undefined,
      trainingData: normalizedTrainingData,
      agentModelData,
      embeddingModelData,
      vlmModelData,
      vlmModelConfigured,
      paragraphUsage: undefined,
      mediaParseUsage,
      mediaParseCache
    };
  }

  const trainingMode = getTrainingModeByCollection({
    trainingType: collection.trainingType ?? DatasetCollectionDataProcessModeEnum.chunk,
    autoIndexes: collection.autoIndexes,
    imageIndex: collection.imageIndex,
    supportImageIndex:
      vlmModelConfigured ||
      getDatasetImageIndexCapability({ vectorModel: embeddingModelData }).supportImageIndex
  });

  const rawTextS3Key = parseState?.rawTextS3Key ?? collection.training?.parse?.rawTextS3Key;
  const pendingName = parseState?.pendingName ?? collection.training?.parse?.pendingName;
  const clearBeforePromote = Boolean(
    parseState?.clearBeforePromote ?? collection.training?.parse?.clearBeforePromote
  );

  // 模板与备份沿用结构化导入，按原坐标读取 XLSX，并保留旧 CSV 逐行解析。
  const structured =
    collection.trainingType === DatasetCollectionDataProcessModeEnum.backup ||
    collection.trainingType === DatasetCollectionDataProcessModeEnum.template;

  const sourceResult = await (async (): Promise<{
    title?: string;
    rawText: string;
    importedTable?: Awaited<ReturnType<typeof readDatasetSourceRawText>>['importedTable'];
    pageBoundaries?: number[];
  } | null> => {
    if (rawTextS3Key) {
      const cachedRawText = await getS3DatasetSource().getDatasetRawTextObject({
        key: rawTextS3Key,
        datasetId: String(dataset._id)
      });
      // 新版本同步临时对象是带页界的信封；旧对象是纯文本，原样兼容。
      // 信封损坏（undefined）按缓存 miss 处理：不把信封串当正文，回退到下面的来源重新读取
      // （否则重试仍读到同一坏对象，永远自愈不了）。
      const parsedCache = parseRawTextCache(cachedRawText);
      if (parsedCache !== undefined) {
        return {
          title: pendingName,
          rawText: parsedCache ? parsedCache.text : cachedRawText,
          importedTable: undefined,
          ...(parsedCache?.pageBoundaries ? { pageBoundaries: parsedCache.pageBoundaries } : {})
        };
      }
      logger.warn('Dataset parse temp rawText cache corrupted, fallback to source re-read', {
        collectionId: String(collection._id),
        rawTextS3Key
      });
    }

    const sourceReadType = await (async () => {
      if (collection.type === DatasetCollectionTypeEnum.link) {
        if (!collection.rawLink) return Promise.reject('rawLink is missing');
        return {
          type: DatasetSourceReadTypeEnum.link,
          sourceId: collection.rawLink,
          selector: collection.metadata?.webPageSelector
        };
      }
      if (collection.type === DatasetCollectionTypeEnum.file) {
        if (!collection.fileId) return Promise.reject('fileId is missing');
        return {
          type: DatasetSourceReadTypeEnum.fileLocal,
          sourceId: String(collection.fileId)
        };
      }
      if (collection.type === DatasetCollectionTypeEnum.apiFile) {
        if (!collection.apiFileId) return Promise.reject('apiFileId is missing');
        return {
          type: DatasetSourceReadTypeEnum.apiFile,
          sourceId: collection.apiFileId,
          apiDatasetServer: dataset.apiDatasetServer
        };
      }
      if (collection.type === DatasetCollectionTypeEnum.externalFile) {
        if (!collection.externalFileUrl) return Promise.reject('externalFileUrl is missing');
        return {
          type: DatasetSourceReadTypeEnum.externalFile,
          sourceId: collection.externalFileUrl,
          externalFileId: collection.externalFileId
        };
      }

      return null;
    })();

    if (!sourceReadType) return null;

    return readDatasetSourceRawText({
      teamId,
      tmbId,
      customPdfParse: collection.customPdfParse,
      getFormatText: !structured,
      backupParse: structured,
      // 解析开关仅对外部解析路径生效;非 customPdfParse 时传 undefined,rawText 缓存沿用旧 key
      sangforFileParseConfig: collection.customPdfParse
        ? getDatasetIultmzhFileParseConfig(dataset)
        : undefined,
      usageId,
      datasetId: String(dataset._id),
      ...sourceReadType
    });
  })();

  if (!sourceResult) return null;
  const { title, rawText, importedTable, pageBoundaries: rawPageBoundaries } = sourceResult;

  // 同步、重训会清空旧分块，普通文档与流式 CSV 都只校验净增向量数。
  const existingCollectionVectorCount = clearBeforePromote
    ? await getVectorCount({
        teamId: String(teamId),
        datasetId: String(dataset._id),
        collectionId: String(collection._id)
      })
    : 0;

  // 结构化 CSV 直接交由 Worker 走流式分批解析写暂存，避免在 Worker 中一次性展开百万行数组与分块对象。
  // template / backup 参数格式化阶段已剥离 paragraphChunkAIMode，且不走 QA 模式。
  if (structured && !importedTable) {
    return {
      collectionUpdate: {
        ...(title && { name: title }),
        rawTextLength: rawText.length,
        hashRawText: hashStr(rawText),
        ...(clearBeforePromote ? { updateTime: new Date() } : {}),
        // 结构化 CSV 不产出页界：显式 skipped（$set 整个子文档，同时清掉旧 boundaries）
        systemPageInfo: { status: 'skipped' } satisfies DatasetCollectionSystemPageInfo
      },
      trainingMode,
      existingCollectionVectorCount,
      streamCsvRawText: rawText,
      trainingData: undefined,
      agentModelData,
      embeddingModelData,
      vlmModelData,
      vlmModelConfigured,
      paragraphUsage: undefined
    };
  }
  // 3. LLM Pargraph
  const { resultText, totalInputTokens, totalOutputTokens, cacheReadTokens, cacheCreationTokens } =
    await requestLLMPargraph({
      rawText,
      modelId: agentModelData?.modelId ?? dataset.agentModelId,
      teamId,
      billId: usageId,
      paragraphChunkAIMode: importedTable ? undefined : collection.paragraphChunkAIMode
    });
  // 跳过 AI 分段时没有用量，不要求文本模型存在；实际消耗不能在缺少计费元数据时静默漏记。
  let paragraphUsage: Parameters<typeof pushLLMTrainingUsage>[0] | undefined;
  if (
    totalInputTokens > 0 ||
    totalOutputTokens > 0 ||
    (cacheReadTokens ?? 0) > 0 ||
    (cacheCreationTokens ?? 0) > 0
  ) {
    if (!agentModelData) throw new Error('AI paragraph model metadata unavailable for billing');
    paragraphUsage = {
      teamId,
      model: agentModelData,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      usageId,
      type: UsageItemTypeEnum.training_paragraph
    };
  }

  // 文本被 LLM 段落改写后行号与内容不再对应，此时不写边界。
  // 只按「结果文本是否与原文相同」判断：LLM 调用成功但原样返回（totalInputTokens>0 但文本未变）仍可沿用边界。
  const textRewritten = resultText !== rawText;
  const pageBoundaries = textRewritten ? undefined : rawPageBoundaries;

  // 4. Chunk split
  const chunks =
    importedTable?.chunks ??
    (await rawText2Chunks({
      rawText: resultText,
      chunkTriggerType: collection.chunkTriggerType,
      chunkTriggerMinSize: collection.chunkTriggerMinSize,
      chunkSize: collection.chunkSize,
      paragraphChunkDeep: collection.paragraphChunkDeep,
      paragraphChunkMinSize: collection.paragraphChunkMinSize,
      maxSize: getLLMMaxChunkSize(agentModelData),
      overlapRatio:
        collection.trainingType === DatasetCollectionDataProcessModeEnum.chunk ? 0.2 : 0,
      customReg: collection.chunkSplitter ? [collection.chunkSplitter] : [],
      chunkSettingMode: collection.chunkSettingMode,
      trainingType: collection.trainingType,
      backupParse: structured,
      pageBoundaries
    }));

  // 结构化表格导入按精确块数校验，非结构化文档维持 70% 预估。
  const predictedLen = predictDataLimitLength(trainingMode, chunks);
  const estimatedNewLen = structured ? predictedLen : Math.round(predictedLen * 0.7);
  await checkDatasetIndexLimit({
    teamId,
    insertLen: estimatedNewLen - existingCollectionVectorCount
  });
  // 'done'：边界可用；'stale'：解析侧有边界但文本被改写后行区间失效；'skipped'：解析未产出边界。
  // 消费方只判非 'done'，取值名不进对外契约。
  let pagingStatus: 'done' | 'stale' | 'skipped' = 'skipped';
  if (pageBoundaries) {
    pagingStatus = 'done';
  } else if (rawPageBoundaries) {
    pagingStatus = 'stale';
  }

  const trainingData = chunks.map((item, index) => ({
    ...item,
    indexes: item.indexes?.map((text) => ({
      type: DatasetDataIndexTypeEnum.custom,
      text
    })),
    chunkIndex: index
  }));

  return {
    collectionUpdate: {
      ...(title && { name: title }),
      rawTextLength: importedTable?.rawTextLength ?? resultText.length,
      // 始终按源正文 rawText 计算哈希，确保 AI 分段加标题后 syncCollection 对比同一源文返回 sameRaw 而非重复重建。
      ...(importedTable ? {} : { hashRawText: hashStr(rawText) }),
      ...(clearBeforePromote ? { updateTime: new Date() } : {}),
      // 重新解析时只更新系统页码字段，用户 metadata 始终保持原样。
      systemPageInfo: {
        ...(pageBoundaries ? { boundaries: pageBoundaries } : {}),
        status: pagingStatus
      } satisfies DatasetCollectionSystemPageInfo
    },
    trainingMode,
    existingCollectionVectorCount,
    streamCsvRawText: undefined,
    trainingData,
    agentModelData,
    embeddingModelData,
    vlmModelData,
    vlmModelConfigured,
    paragraphUsage,
    mediaParseUsage: undefined,
    mediaParseCache: undefined
  };
};
