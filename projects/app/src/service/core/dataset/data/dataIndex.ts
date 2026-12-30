import { DatasetSynonymRepoToken } from '@fastgpt/dal/db/repos/datasetSynonym/repo';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import type { RecordVectorUsage } from '@/service/support/wallet/usage/push';
import { VectorInsertOutcomeUnknownError } from '@fastgpt/service/common/vectorDB/type';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { UsageTaskRepoToken } from '@fastgpt/dal/db/repos/usageTask/repo';
import { lockDatasetCollectionForChunkWrite } from '@fastgpt/service/core/dataset/training/orchestration';
import { persistChunkImageReferences } from '@fastgpt/service/core/dataset/data/inlineImages/entity';
import { getChunkImageReferences } from '@fastgpt/service/core/dataset/data/inlineImages/utils';
import { insertDatasetDataVector } from '@fastgpt/service/common/vectorDB/controller';
import {
  registerVectorWrite,
  publishVectorChange
} from '@fastgpt/service/core/dataset/vectorTask/service';
import { VectorTaskRepoToken } from '@fastgpt/dal/db/repos/vectorTask/repo';
import { pushCollectionUpdateJob } from '@fastgpt/service/core/dataset/collection/mq';
import type {
  DatasetDataIndexItemReadType,
  DatasetDataIndexItemType,
  DatasetDataItemType
} from '@fastgpt/global/core/dataset/type';
import { isImageEmbeddingModel } from '@fastgpt/global/core/ai/model/utils';
import { runInTransaction, withMongoCommitTimeout } from '@fastgpt/dal/db/transaction';
import { DatasetDataIndexTypeEnum } from '@fastgpt/global/core/dataset/data/constants';
import { countPromptTokens } from '@fastgpt/service/common/string/tiktoken';
import { text2Chunks } from '@fastgpt/service/worker/function';
import type { EmbeddingModelDataType } from '@fastgpt/global/core/ai/model/schema';
import type { GetVectorsRateLimitWaiter } from '@fastgpt/service/core/ai/embedding';
import { getMultipleDataToBase64 } from '@fastgpt/service/common/system/constants';
import {
  isImageEmbeddingIndex,
  isValidImageEmbeddingSource,
  normalizeDatasetIndexImageToModelInput
} from '@fastgpt/service/core/dataset/search/utils';
import { uniqueDatasetDataMarkdownImageUrls } from '@fastgpt/service/core/dataset/data/utils';
import {
  isDatasetDataEditableIndexType,
  isDatasetDataSystemIndexType
} from '@fastgpt/global/core/dataset/data/utils';
import { minChunkSize } from '@fastgpt/global/core/dataset/training/utils';
import { getDatasetSynonymTransformContext } from '@fastgpt/service/core/dataset/synonym/service';
import { serviceEnv } from '@fastgpt/service/env';

export type DatasetDataIndexDraft = Omit<DatasetDataIndexItemType, 'dataId'> & {
  dataId?: string;
};

/**
 * 描述一组新的索引应该如何应用到已有索引。
 *
 * `dataId` 同时也是向量库里的向量 id。更新索引时，patch 会先保留旧的
 * dataId，等新向量写入成功后再替换成新的向量 id，最后写回 MongoDB。
 */
export type DatasetDataIndexPatch =
  | {
      type: 'create';
      index: DatasetDataIndexDraft;
      skipped?: boolean;
    }
  | {
      type: 'update';
      index: DatasetDataIndexItemType;
      skipped?: boolean;
    }
  | {
      type: 'delete';
      index: DatasetDataIndexItemReadType;
    }
  | {
      type: 'unChange';
      index: DatasetDataIndexItemType;
    };

/**
 * 给索引文本补充集合上下文，让检索时能利用前缀信息。
 * 这里需要保持幂等，因为调用方可能传入已经在上一次全量更新中加过前缀的索引。
 */
const formatIndexTextWithPrefix = (text: string, indexPrefix?: string) => {
  if (indexPrefix && !text.startsWith(indexPrefix)) {
    return `${indexPrefix}\n${text}`;
  }
  return text;
};

/**
 * 按 embedding token 预算拆分索引正文，并给每个最终 chunk 补上集合前缀。
 *
 * 这个 helper 总是走 text2Chunks，避免绕过索引分块的文本规范化；调用方通过
 * `indexSize` 控制期望索引粒度，通过 `maxToken` 控制 embedding provider 硬上限。
 * indexSize 下限沿用知识库分块最小值，避免 prefix 挤压后传入过小 token 预算。
 */
const splitIndexTextByTokenLimit = async ({
  text,
  indexSize,
  maxToken,
  indexPrefix
}: {
  text: string;
  indexSize: number;
  maxToken: number;
  indexPrefix?: string;
}) => {
  const trimmedText = text.trim();
  if (!trimmedText) return [];

  const prefixTokens = indexPrefix
    ? await countPromptTokens(`${indexPrefix}\n`, { source: 'dataset_index' })
    : 0;
  const maxContentTokens = maxToken - prefixTokens;

  if (maxContentTokens <= 0) {
    throw new Error('Dataset index prefix is too long for embedding token limit');
  }
  if (maxContentTokens < minChunkSize) {
    throw new Error('Dataset index content token budget is smaller than minimum chunk size');
  }
  const normalizedIndexSize = Math.max(indexSize, minChunkSize);
  const chunkTokenLimit = Math.min(normalizedIndexSize, maxContentTokens);

  // 入库索引和 query 不一样：这里允许一条 index 拆成多条，以尽量保留原始内容。
  // 每条最终文本都会拼上 indexPrefix，所以正文预算必须先扣掉前缀 token。
  const chunks = (
    await text2Chunks({
      text: trimmedText,
      chunkSize: chunkTokenLimit,
      maxSize: chunkTokenLimit,
      lengthUnit: 'token'
    })
  ).chunks;

  return chunks
    .map((chunk) => formatIndexTextWithPrefix(chunk, indexPrefix))
    .filter((item) => item.trim());
};

/**
 * 构建最终可写入 embedding 的索引文本。
 *
 * 默认保持旧语义：未超过 embedding 上限的既有索引不强行重分块，避免无谓重建向量。
 * 超过上限时再按 `min(max(indexSize, 64), maxToken - prefixTokens)` 做 token-safe 二次拆分。
 */
const buildEmbeddingSafeIndexTexts = async ({
  text,
  indexSize,
  maxToken,
  indexPrefix
}: {
  text: string;
  indexSize: number;
  maxToken: number;
  indexPrefix?: string;
}) => {
  const trimmedText = text.trim();
  if (!trimmedText) return [];

  const formattedText = formatIndexTextWithPrefix(text, indexPrefix);
  if ((await countPromptTokens(formattedText, { source: 'dataset_index' })) <= maxToken) {
    return [formattedText];
  }

  return splitIndexTextByTokenLimit({
    text: trimmedText,
    indexSize,
    maxToken,
    indexPrefix
  });
};

/**
 * 数据索引变更的共享操作类。
 *
 * 这里集中维护索引的完整生命周期：
 * - 根据数据内容生成系统索引
 * - 在向量化前规范化并切分自定义索引
 * - 对比当前索引和下一版索引，生成 patch
 * - 写入或删除向量记录
 * - 更新 Mongo 中的 `indexes` 数组
 *
 * 这些步骤需要放在一起维护，因为 Mongo 索引里的 `dataId` 必须和向量库 id 保持一致。
 */
export class DatasetDataIndexOperation {
  private readonly model?: EmbeddingModelDataType;

  constructor(model?: EmbeddingModelDataType) {
    this.model = model;
  }

  get maxToken() {
    return this.getEmbeddingModel().config.maxToken;
  }

  private getEmbeddingModel(): EmbeddingModelDataType {
    return this.model!;
  }

  /**
   * 从数据正文中收集需要生成图片向量的图片源。
   *
   * 主图片 `imageId` 是图片数据自身的内容，只要模型支持图片向量就会生成；
   * markdown 图片受 collection 的 imageIndex 开关控制，避免未开启图片索引的普通文本
   * 数据被隐式生成额外图片向量。
   */
  getImageEmbeddingSources({
    q = '',
    a = '',
    imageId, // 纯图数据
    imageIndex // 文本数据，是否需要提取图片
  }: {
    q?: string;
    a?: string;
    imageId?: string;
    imageIndex?: boolean;
  }) {
    if (!isImageEmbeddingModel(this.getEmbeddingModel())) return [];

    const sources = [
      ...(imageId ? [imageId] : []),
      ...(imageIndex ? uniqueDatasetDataMarkdownImageUrls([q, a]) : [])
    ];

    return Array.from(new Set(sources.filter(isValidImageEmbeddingSource)));
  }

  /**
   * 根据数据内容生成系统维护的索引。
   *
   * 系统索引包含：
   * - `default`：由 question/answer 切分出的文本向量索引；
   * - `imageEmbedding`：由主图片和 markdown 图片源生成的图片向量索引。
   *
   * 这些索引由数据内容重新生成，不允许用户单独编辑。
   */
  async getSystemIndexes({
    q = '',
    a,
    imageId,
    imageIndex,
    indexSize,
    maxIndexSize,
    indexPrefix
  }: {
    q?: string;
    a?: string;
    imageId?: string;
    imageIndex?: boolean;
    indexSize: number;
    maxIndexSize?: number;
    indexPrefix?: string;
  }) {
    const qIndexTexts = await splitIndexTextByTokenLimit({
      text: q,
      indexSize,
      maxToken: maxIndexSize ?? this.maxToken,
      indexPrefix
    });
    const aIndexTexts = a
      ? await splitIndexTextByTokenLimit({
          text: a,
          indexSize,
          maxToken: maxIndexSize ?? this.maxToken,
          indexPrefix
        })
      : [];

    return [
      ...qIndexTexts.map((text) => ({
        text,
        type: DatasetDataIndexTypeEnum.default
      })),
      ...aIndexTexts.map((text) => ({
        text,
        type: DatasetDataIndexTypeEnum.default
      })),
      ...this.getImageEmbeddingSources({
        q,
        a,
        imageId,
        imageIndex
      }).map((text) => ({
        text,
        type: DatasetDataIndexTypeEnum.imageEmbedding
      }))
    ];
  }

  /**
   * 在对比或写入向量前，规范化所有索引草稿。
   *
   * 该流程会保留外部索引、根据数据内容重新生成系统索引、按文本去重，并切分过长的
   * 外部文本索引。文本未变化时会沿用已有 dataId，避免重复重建向量。
   */
  async formatIndexes({
    indexes = [],
    q,
    a = '',
    imageId,
    imageIndex,
    indexSize,
    maxIndexSize,
    indexPrefix
  }: {
    indexes?: DatasetDataIndexDraft[];
    q: string;
    a?: string;
    imageId?: string;
    imageIndex?: boolean;
    indexSize: number;
    maxIndexSize?: number;
    indexPrefix?: string;
  }): Promise<DatasetDataIndexDraft[]> {
    indexes = indexes.map((item) => ({
      text: typeof item.text === 'string' ? item.text : String(item.text),
      type: item.type || DatasetDataIndexTypeEnum.custom,
      dataId: item.dataId
    }));

    const systemIndexes = await this.getSystemIndexes({
      q,
      a,
      imageId,
      imageIndex,
      indexSize,
      maxIndexSize: maxIndexSize ?? this.maxToken,
      indexPrefix
    });

    // 系统索引由当前数据内容重新生成；传入 indexes 里的系统索引只用于复用旧 dataId。
    let systemIndexesWithExistingIds = this.mergeExistingSystemIndexIds({
      currentIndexes: indexes,
      nextSystemIndexes: systemIndexes
    });

    const systemTextIndexTexts = new Set(
      systemIndexesWithExistingIds
        .filter((item) => item.type !== DatasetDataIndexTypeEnum.imageEmbedding)
        .map((item) => item.text)
    );
    const externalIndexes = indexes.filter((item) => !isDatasetDataSystemIndexType(item.type));

    // 若一个普通文本索引被系统 default 覆盖掉，可以复用它的文本向量 id；
    // imageEmbedding 不能复用文本向量，必须按图片输入重新生成。
    systemIndexesWithExistingIds = systemIndexesWithExistingIds.map((item) => {
      if (item.dataId || item.type !== DatasetDataIndexTypeEnum.default) return item;

      const sameTextIndex = externalIndexes.find(
        (index) => index.text === item.text && !!index.dataId
      );

      return sameTextIndex?.dataId
        ? {
            ...item,
            dataId: sameTextIndex.dataId
          }
        : item;
    });

    indexes = indexes.filter(
      (item, index, self) =>
        !isDatasetDataSystemIndexType(item.type) &&
        !systemTextIndexTexts.has(item.text) &&
        index ===
          self.findIndex((t) => !isDatasetDataSystemIndexType(t.type) && t.text === item.text)
    );
    indexes.push(...systemIndexesWithExistingIds);

    const checkedIndexes = (
      await Promise.all(
        indexes.map(async (item) => {
          if (item.type === DatasetDataIndexTypeEnum.imageEmbedding) {
            return item;
          }
          // 系统文本索引刚由 getSystemIndexes 按最终 prefix 和 token 上限生成，
          // 这里直接复用，避免在同一入库请求内再次投递 token worker 计数。
          if (isDatasetDataSystemIndexType(item.type)) {
            return item;
          }

          const indexTexts = await buildEmbeddingSafeIndexTexts({
            text: item.text,
            indexSize,
            maxToken: maxIndexSize ?? this.maxToken,
            indexPrefix: item.type === DatasetDataIndexTypeEnum.default ? indexPrefix : undefined
          });

          if (indexTexts.length > 1 || indexTexts[0] !== item.text) {
            return indexTexts.map((text) => ({
              text,
              type: item.type
            }));
          }

          return item;
        })
      )
    )
      .flat()
      .filter((item) => !!item.text.trim());

    return checkedIndexes;
  }

  /**
   * 系统索引重新生成后，重新挂回当前系统索引的 dataId。
   *
   * 系统索引来自内容，调用方通常会先生成没有 id 的草稿。这里按类型和文本匹配，
   * 让未变化的系统索引继续指向已有向量记录。
   */
  mergeExistingSystemIndexIds({
    currentIndexes,
    nextSystemIndexes
  }: {
    currentIndexes: Array<
      Pick<DatasetDataIndexItemReadType, 'type' | 'text'> & { dataId?: string }
    >;
    nextSystemIndexes: DatasetDataIndexDraft[];
  }) {
    const getIndexKey = (
      index:
        | Pick<DatasetDataIndexItemReadType, 'type' | 'text'>
        | Pick<DatasetDataIndexDraft, 'type' | 'text'>
    ) => `${index.type || DatasetDataIndexTypeEnum.custom}:${index.text}`;
    const existingSystemIndexMap = new Map(
      currentIndexes
        .filter((index) => isDatasetDataSystemIndexType(index.type))
        .map((index) => [getIndexKey(index), index])
    );

    return nextSystemIndexes.map((index) => {
      const existingIndex = isDatasetDataSystemIndexType(index.type)
        ? existingSystemIndexMap.get(getIndexKey(index))
        : undefined;
      return {
        ...index,
        ...(existingIndex?.dataId && { dataId: existingIndex.dataId })
      };
    });
  }

  /**
   * 对比已存索引和下一版索引，生成需要执行的向量操作。
   *
   * 可选 filter 用于数据级更新时只 patch 系统索引，避免影响人工维护的自定义索引。
   * 可选 comparator 用于让调用方决定除文本外的字段变化是否需要重建向量。
   */
  buildPatch({
    currentIndexes,
    nextIndexes,
    currentIndexFilter,
    isSameIndex
  }: {
    currentIndexes: DatasetDataIndexItemReadType[];
    nextIndexes: DatasetDataIndexDraft[];
    currentIndexFilter?: (index: DatasetDataIndexItemReadType) => boolean;
    isSameIndex?: (current: DatasetDataIndexItemReadType, next: DatasetDataIndexDraft) => boolean;
  }) {
    const patchResult: DatasetDataIndexPatch[] = [];
    const filteredCurrentIndexes = currentIndexFilter
      ? currentIndexes.filter(currentIndexFilter)
      : currentIndexes;

    // 当前过滤集合中存在、但下一版不存在的索引，需要同时删除 Mongo 索引项和向量记录。
    for (const item of filteredCurrentIndexes) {
      const index = nextIndexes.find((index) => index.dataId === item.dataId);
      if (!index) {
        patchResult.push({
          type: 'delete',
          index: item
        });
      }
    }

    // 没有 dataId 的草稿需要创建新向量；已有 dataId 的草稿根据内容变化决定复用或重建。
    for (const item of nextIndexes) {
      if (!item.dataId) {
        patchResult.push({
          type: 'create',
          index: item
        });
        continue;
      }

      const index = currentIndexes.find((index) => index.dataId === item.dataId);
      if (!index) continue;

      if (
        (
          isSameIndex ??
          ((current, next) => current.text === next.text && current.type === next.type)
        )(index, item)
      ) {
        patchResult.push({
          type: 'unChange',
          index: {
            ...item,
            dataId: index.dataId
          }
        });
      } else {
        patchResult.push({
          type: 'update',
          index: {
            ...item,
            dataId: index.dataId
          }
        });
      }
    }

    return patchResult;
  }

  /**
   * 将 patch 转回 Mongo `indexes` 数组结构。
   * delete 项会被过滤掉，create/update/unChange 项会保留下来。
   */
  getWritablePatchIndexes(patchResult: DatasetDataIndexPatch[]) {
    return patchResult
      .filter((item) => item.type !== 'delete' && !('skipped' in item && item.skipped))
      .map((item) => item.index) as DatasetDataIndexItemType[];
  }

  private async insertIndexVectorIds({
    indexes,
    teamId,
    datasetId,
    collectionId,
    transformText,
    waitForRateLimit
  }: {
    indexes: DatasetDataIndexDraft[];
    teamId: string;
    datasetId: string;
    collectionId: string;
    transformText?: (text: string) => string;
    waitForRateLimit?: GetVectorsRateLimitWaiter;
  }) {
    const embModel = this.getEmbeddingModel();
    // 批量入口一次求值下传：管理员中途保存配置不会让同批索引出现混合形态
    const toBase64 = getMultipleDataToBase64();
    const vectorInputItems = (
      await Promise.all(
        indexes.map(async (index) => {
          if (!isImageEmbeddingIndex(index)) {
            return {
              item: index,
              input: transformText?.(index.text) ?? index.text
            };
          }

          if (!isImageEmbeddingModel(embModel) || !isValidImageEmbeddingSource(index.text)) {
            return;
          }

          try {
            return {
              item: index,
              input: {
                type: 'image' as const,
                input: await normalizeDatasetIndexImageToModelInput({
                  imageUrl: index.text,
                  datasetId,
                  toBase64
                })
              }
            };
          } catch {
            return;
          }
        })
      )
    ).filter(Boolean) as {
      item: DatasetDataIndexDraft;
      input: string | { type: 'image'; input: string };
    }[];

    // 仅实际提交向量时才有写入凭据。调用方据此区分未调用和模型返回 0。
    let writingId: string | undefined;
    const insertResult = vectorInputItems.length
      ? await insertDatasetDataVector({
          beforeInsert: async () => {
            writingId = await registerVectorWrite({ teamId, datasetId, collectionId });
          },
          inputs: vectorInputItems.map((item) => item.input),
          // 全文原文与向量一一对应：Milvus 写入 modeldata_v2，各 SQL 向量库经外置分词后写入 fulltext_tokens。
          // imageEmbedding 只写稠密向量，全文文本必须为空串（不写图片 URL/S3 key），与迁移行为保持一致。
          texts: vectorInputItems.map((item) => (typeof item.input === 'string' ? item.input : '')),
          model: embModel,
          teamId,
          datasetId,
          collectionId,
          waitForRateLimit
        })
      : { tokens: 0, insertIds: [] as string[] };

    if (writingId) {
      try {
        await injectRepo(VectorTaskRepoToken).confirmWrite(writingId);
      } catch (cause) {
        throw new VectorInsertOutcomeUnknownError(cause);
      }
    }
    const insertedIndexIdMap = new WeakMap<DatasetDataIndexDraft, string>();
    vectorInputItems.forEach(({ item }, index) => {
      const dataId = insertResult.insertIds[index];
      if (dataId) {
        insertedIndexIdMap.set(item, dataId);
      }
    });

    return {
      writingId,
      tokens: insertResult.tokens,
      insertedIndexIdMap
    };
  }

  /**
   * 为需要新向量 id 的 patch 项写入向量。
   *
   * 这里会原地修改 patch，让后续 Mongo 写入直接使用新的 dataId，避免调用方再做一次映射。
   */
  async insertVectorForPatch({
    patchResult,
    teamId,
    datasetId,
    collectionId,
    transformText,
    waitForRateLimit
  }: {
    patchResult: DatasetDataIndexPatch[];
    teamId: string;
    datasetId: string;
    collectionId: string;
    transformText?: (text: string) => string;
    waitForRateLimit?: GetVectorsRateLimitWaiter;
  }) {
    const insertItems = patchResult.filter(
      (item) => item.type === 'create' || item.type === 'update'
    );
    if (insertItems.length === 0) return { tokens: 0, writingId: undefined };

    const { tokens, writingId, insertedIndexIdMap } = await this.insertIndexVectorIds({
      indexes: insertItems.map((item) => item.index),
      teamId,
      datasetId,
      collectionId,
      transformText,
      waitForRateLimit
    });

    insertItems.forEach((item) => {
      const dataId = insertedIndexIdMap.get(item.index);
      if (dataId) {
        item.index.dataId = dataId;
      } else {
        item.skipped = true;
      }
    });

    return { tokens, writingId };
  }

  /**
   * 为一组新的索引草稿写入向量。
   * 单个索引创建/更新路径没有 patch 对象，会使用这个方法。
   */
  async insertVectors({
    indexes,
    teamId,
    datasetId,
    collectionId,
    transformText
  }: {
    indexes: DatasetDataIndexDraft[];
    teamId: string;
    datasetId: string;
    collectionId: string;
    transformText?: (text: string) => string;
  }) {
    const { tokens, writingId, insertedIndexIdMap } = await this.insertIndexVectorIds({
      indexes,
      teamId,
      datasetId,
      collectionId,
      transformText
    });

    return {
      tokens,
      writingId,
      indexes: indexes
        .map((item) => {
          const dataId = insertedIndexIdMap.get(item);
          if (!dataId) return;
          return {
            ...item,
            dataId
          };
        })
        .filter(Boolean) as DatasetDataIndexItemType[]
    };
  }

  /**
   * 创建或更新一条人工维护的数据索引。
   *
   * 系统维护的索引类型不允许单独保存，因为它们的生命周期绑定在数据内容或图片处理上。
   * 更新时会先写入新向量，再替换 Mongo 索引项；旧向量会在索引项替换成功后删除。
   */
  async writeDatasetDataIndex({
    recordUsage,
    data,
    indexDataId,
    type,
    text
  }: {
    data: DatasetDataItemType;
    recordUsage?: RecordVectorUsage;
    indexDataId?: string;
    type: DatasetDataIndexTypeEnum;
    text: string;
  }) {
    const trimText = text.trim();
    if (!trimText) {
      return Promise.reject('Dataset data index text is required');
    }

    if (!isDatasetDataEditableIndexType(type)) {
      return Promise.reject('System indexes cannot be saved separately');
    }

    const textTokens = await countPromptTokens(trimText, { source: 'dataset_index' });
    if (textTokens > this.maxToken) {
      return Promise.reject('Dataset data index text is too long');
    }

    const datasetDataRepo = injectRepo(DatasetDataRepoToken);
    const synonymEnabled = serviceEnv.DATASET_SYNONYM_ENABLED;
    // 鉴权 DTO 会把缺失时间填成纪元时间，写入条件必须来自数据库快照。
    const currentData = await datasetDataRepo.findRebuildSnapshotById({ id: String(data.id) });
    if (
      !currentData ||
      currentData.teamId !== String(data.teamId) ||
      currentData.datasetId !== String(data.datasetId) ||
      currentData.collectionId !== String(data.collectionId)
    )
      return Promise.reject(DatasetErrEnum.unExistData);
    const sourceData = {
      ...currentData,
      id: currentData._id,
      // 启用同义词时保留原水合行为。关闭时，null 同时匹配缺失字段与显式 null。
      updateTime:
        synonymEnabled && currentData.updateTime === undefined
          ? new Date()
          : (currentData.updateTime ?? null)
    };
    const targetIndex = indexDataId
      ? sourceData.indexes.find((item) => item.dataId === indexDataId)
      : undefined;

    // 有 indexDataId 但是找不到对应的 index，认为是错误的数据
    if (indexDataId && !targetIndex) {
      return Promise.reject('Dataset data index not found');
    }

    // 校验数据库中目标索引的原类型：系统索引与高版本未知只读索引均不允许改写。
    if (targetIndex && !isDatasetDataEditableIndexType(targetIndex.type)) {
      return Promise.reject('System indexes cannot be saved separately');
    }

    // 内容和类型都没变时直接复用旧索引，避免重复消耗 embedding tokens。
    if (targetIndex && targetIndex.text === trimText && targetIndex.type === type) {
      return {
        index: {
          type: targetIndex.type,
          text: targetIndex.text,
          dataId: targetIndex.dataId
        },
        tokens: 0
      };
    }

    const synonymContext = synonymEnabled
      ? await getDatasetSynonymTransformContext({
          teamId: sourceData.teamId,
          datasetId: sourceData.datasetId
        })
      : undefined;

    const insertResult = await this.insertVectors({
      indexes: [
        {
          type,
          text: trimText
        }
      ],
      teamId: sourceData.teamId,
      datasetId: sourceData.datasetId,
      collectionId: sourceData.collectionId,
      transformText: synonymContext?.transformText
    });
    const newIndex = insertResult.indexes[0];
    const tokens = insertResult.tokens;
    if (!newIndex) {
      throw new Error('Dataset data index vector was not created');
    }
    const createdIndex = newIndex;
    const hasIndexS3Ttl = getChunkImageReferences([{ indexes: [{ text: trimText }] }]).size > 0;
    await runInTransaction(
      async (tx) => {
        await lockDatasetCollectionForChunkWrite({
          vectorModelId: this.model?.modelId,
          teamId: String(sourceData.teamId),
          datasetId: String(sourceData.datasetId),
          collectionId: String(sourceData.collectionId),
          tx
        });
        if (synonymContext?.isCurrent && !(await synonymContext.isCurrent(tx))) {
          throw new Error('同义词配置已变化，请重试索引更新');
        }

        const now = new Date();
        await persistChunkImageReferences({
          teamId: String(sourceData.teamId),
          datasetId: String(sourceData.datasetId),
          collectionId: String(sourceData.collectionId),
          data: [{ indexes: [{ text: trimText }] }],
          tx
        });
        const modifiedCount = targetIndex
          ? await datasetDataRepo.replaceCustomIndex({
              id: String(sourceData.id),
              oldVectorId: targetIndex.dataId,
              newIndex: createdIndex,
              expectedUpdateTime: sourceData.updateTime ?? null,
              updateTime: now,
              tx
            })
          : await datasetDataRepo.prependCustomIndex({
              id: String(sourceData.id),
              newIndex: createdIndex,
              expectedUpdateTime: sourceData.updateTime ?? null,
              updateTime: now,
              tx
            });
        if (modifiedCount !== 1) {
          throw new Error('数据已变化，请重试索引更新');
        }

        await publishVectorChange({
          scope: sourceData,
          writingId: insertResult.writingId,
          retired: targetIndex ? [targetIndex.dataId] : [],
          retained: [createdIndex.dataId],
          tx
        });
        if (insertResult.writingId) await recordUsage?.(tokens, tx);
      },
      withMongoCommitTimeout([
        VectorTaskRepoToken,
        DatasetDataRepoToken,
        DatasetRepoToken,
        DatasetCollectionRepoToken,
        ...(recordUsage ? [UsageTaskRepoToken] : []),
        ...(synonymContext ? [DatasetSynonymRepoToken] : []),
        ...(hasIndexS3Ttl ? [S3TtlRepoToken] : [])
      ])
    );

    notifyDatasetCollectionUpdate({
      collectionId: sourceData.collectionId,
      datasetId: sourceData.datasetId,
      teamId: sourceData.teamId
    });

    return {
      index: newIndex,
      tokens
    };
  }

  /**
   * 删除一条人工维护的数据索引及其向量记录。
   */
  async deleteDatasetDataIndex({
    data,
    indexDataId
  }: {
    data: DatasetDataItemType;
    indexDataId: string;
  }) {
    const targetIndex = data.indexes.find((item) => item.dataId === indexDataId);
    if (!targetIndex) {
      return Promise.reject('Dataset data index not found');
    }
    if (!isDatasetDataEditableIndexType(targetIndex.type)) {
      return Promise.reject('System indexes cannot be deleted separately');
    }

    await runInTransaction(
      async (tx) => {
        await lockDatasetCollectionForChunkWrite({
          vectorModelId: this.model?.modelId,
          teamId: String(data.teamId),
          datasetId: String(data.datasetId),
          collectionId: String(data.collectionId),
          tx
        });
        const removed = await injectRepo(DatasetDataRepoToken).removeCustomIndex({
          id: String(data.id),
          vectorId: indexDataId,
          updateTime: new Date(),
          tx
        });

        if (!removed) return;
        await publishVectorChange({ scope: data, retired: [indexDataId], tx });
      },
      withMongoCommitTimeout([
        VectorTaskRepoToken,
        DatasetDataRepoToken,
        DatasetRepoToken,
        DatasetCollectionRepoToken
      ])
    );

    notifyDatasetCollectionUpdate({
      collectionId: data.collectionId,
      datasetId: data.datasetId,
      teamId: data.teamId
    });
  }
}

/**
 * 通知 collection 重新计算统计信息和更新时间（写后去抖通知）。
 * 投递失败已由 MQ 服务记录日志，这里统一接住异步 rejection，避免冒泡为未捕获异常，同时保留底层可等待、可报错契约。
 */
export const notifyDatasetCollectionUpdate = ({
  collectionId,
  datasetId,
  teamId
}: {
  collectionId: string;
  datasetId: string;
  teamId: string;
}) => {
  void pushCollectionUpdateJob({
    collectionId: String(collectionId),
    datasetId: String(datasetId),
    teamId: String(teamId)
  }).catch(() => {});
};

/**
 * 创建一条自定义数据索引及其向量记录。
 *
 * 底层操作会校验该索引不是系统维护类型，使用指定 embedding 模型写入新向量，
 * 将生成的向量 dataId 追加到 data.indexes，并返回创建后的索引和 token 消耗。
 */
export const createDatasetDataIndex = async ({
  data,
  type,
  text,
  recordUsage,
  model
}: {
  data: DatasetDataItemType;
  type: DatasetDataIndexTypeEnum;
  text: string;
  recordUsage?: RecordVectorUsage;
  model: EmbeddingModelDataType;
}) => {
  return new DatasetDataIndexOperation(model).writeDatasetDataIndex({
    recordUsage,
    data,
    type,
    text
  });
};

/**
 * 更新一条已有的自定义数据索引，并按需重建向量记录。
 *
 * 如果文本和类型都未变化，不会重新生成向量。否则会先写入替换向量，再替换 Mongo
 * 中的索引项，最后删除旧向量，并返回更新后的索引和 token 消耗。
 */
export const updateDatasetDataIndex = async ({
  data,
  indexDataId,
  type,
  text,
  recordUsage,
  model
}: {
  data: DatasetDataItemType;
  indexDataId: string;
  type: DatasetDataIndexTypeEnum;
  text: string;
  recordUsage?: RecordVectorUsage;
  model: EmbeddingModelDataType;
}) => {
  return new DatasetDataIndexOperation(model).writeDatasetDataIndex({
    recordUsage,
    data,
    indexDataId,
    type,
    text
  });
};

export const deleteDatasetDataIndex = async ({
  data,
  indexDataId
}: {
  data: DatasetDataItemType;
  indexDataId: string;
}) => {
  return new DatasetDataIndexOperation().deleteDatasetDataIndex({
    data,
    indexDataId
  });
};
