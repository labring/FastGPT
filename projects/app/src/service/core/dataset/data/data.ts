import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import type { RecordVectorUsage } from '@/service/support/wallet/usage/push';
import { isDeepStrictEqual } from 'node:util';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { DatasetQaTrainingRepoToken } from '@fastgpt/dal/db/repos/datasetQaTraining/repo';
import { DatasetSynonymRepoToken } from '@fastgpt/dal/db/repos/datasetSynonym/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { UsageTaskRepoToken } from '@fastgpt/dal/db/repos/usageTask/repo';
import { VectorTaskRepoToken } from '@fastgpt/dal/db/repos/vectorTask/repo';
import { lockDatasetCollectionForChunkWrite } from '@fastgpt/service/core/dataset/training/orchestration';
import {
  settleDatasetTrainingRoundAfterWrite,
  touchDatasetTrainingRound
} from '@fastgpt/service/core/dataset/training/runtime';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import type {
  UpdateDatasetDataPropsType,
  DatasetDataIndexItemType,
  DatasetDataIndexTypeRead,
  DatasetDataItemType,
  CreateDatasetDataPropsType
} from '@fastgpt/global/core/dataset/type';
import type { EmbeddingModelDataType } from '@fastgpt/global/core/ai/model/schema';
import type { GetVectorsRateLimitWaiter } from '@fastgpt/service/core/ai/embedding';
import { runInTransaction, withMongoCommitTimeout } from '@fastgpt/dal/db/transaction';
import type { DbSession, DialectAwareRepoToken } from '@fastgpt/dal/db/types';
import { isS3ObjectKey, removeS3TTL, scheduleS3Deletion } from '@fastgpt/service/common/s3/utils';
import { isAuthorizedDatasetFileS3Key } from '@fastgpt/service/common/s3/sources/dataset/key';
import {
  isDatasetDataDocumentWorkStatus,
  getDatasetDataExternalIndexes,
  isDatasetDataDocumentTrainingStatus,
  isDatasetDataFailed,
  isDatasetDataSystemIndexType
} from '@fastgpt/global/core/dataset/data/utils';
import {
  DatasetDataIndexOperation,
  notifyDatasetCollectionUpdate,
  type DatasetDataIndexDraft
} from '@/service/core/dataset/data/dataIndex';
import { DatasetDataIndexTypeEnum } from '@fastgpt/global/core/dataset/data/constants';
import { DatasetCollectionDataProcessModeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  getCachedDatasetSynonymConfig,
  getDatasetSynonymMatcher,
  getDatasetSynonymTransformContext
} from '@fastgpt/service/core/dataset/synonym/service';
import { serviceEnv } from '@fastgpt/service/env';
import { publishVectorChange } from '@fastgpt/service/core/dataset/vectorTask/service';
import { assertDatasetDataWritable } from '@fastgpt/service/core/dataset/data/utils';
import { persistChunkImageReferences } from '@fastgpt/service/core/dataset/data/inlineImages/entity';
import { getChunkImageReferences } from '@fastgpt/service/core/dataset/data/inlineImages/utils';
import { isDeletableDatasetImageKey } from '@fastgpt/service/core/dataset/image/utils';
import { formatMediaChunkContextText } from '@fastgpt/global/core/dataset/utils';

/** 删除只需要定位信息和派生资源，调用方无需构造页面展示字段。 */
type DeleteDatasetDataProps = Pick<
  DatasetDataItemType,
  'id' | 'teamId' | 'datasetId' | 'collectionId' | 'indexes' | 'imageId'
>;

/** 检查持久化快照中的索引或草稿索引是否包含当前版本无法识别的高版本未知类型。 */
const hasUnknownIndexType = (indexes?: ReadonlyArray<{ type?: DatasetDataIndexTypeRead }>) =>
  Boolean(indexes?.some((index) => index.type === UNKNOWN_ENUM_VALUE));

/** 提交边界由上层注入；数据写入回调无需接收租约对象。 */
export type CommitDatasetData = (
  write: (tx: DbSession) => Promise<void>,
  repos?: readonly DialectAwareRepoToken[]
) => Promise<void>;

/** 复用现有 tx 与自定义提交边界互斥；均未传入时自行开启事务。 */
type DatasetDataWriteOptions =
  | { tx?: DbSession; commit?: never }
  | { tx?: never; commit: CommitDatasetData };

type UpdateDatasetDataByIndexesProps = Omit<UpdateDatasetDataPropsType, 'indexes' | 'q'> & {
  recordUsage?: RecordVectorUsage;
  /** 仅 API 转存阶段传入，业务数据与取消临时清理共享实际提交事务。 */
  imageUploadKeys?: string[];
  /** 替换索引必须等待整个事务提交，不能传入尚未提交的外部 session。 */
  commit?: CommitDatasetData;
  q?: string;
  indexes?: NonNullable<UpdateDatasetDataPropsType['indexes']>;
  /** 首次训练产生的派生图片描述，与 indexes 在同一次 CAS 中写回。 */
  imageDescMap?: Record<string, string>;
  model: EmbeddingModelDataType;
  indexSize?: number;
  imageIndex?: boolean;
  /** 重建索引时忽略文本相同判断，确保切换 embedding model 后重新生成向量。 */
  forceRebuild?: boolean;
  waitForRateLimit?: GetVectorsRateLimitWaiter;
};

type UpdateDatasetDataSystemIndexesProps = Omit<
  UpdateDatasetDataByIndexesProps,
  'indexes' | 'q' | 'forceRebuild' | 'imageDescMap' | 'commit'
> & {
  q?: string;
  imageIndex?: boolean;
  indexes?: DatasetDataIndexDraft[];
};

type RebuildDatasetDataIndexesProps = {
  dataId: string;
  model: EmbeddingModelDataType;
  commit?: CommitDatasetData;
  recordUsage?: RecordVectorUsage;
  /** 仅同义词重建允许复用输入未变化的向量；模型切换必须全量生成。 */
  diffSynonym?: boolean;
  waitForRateLimit?: GetVectorsRateLimitWaiter;
};

/*
  数据进入 data/dataIndex 层时，VLM 图片描述索引已经由训练链路提前处理。
  这里只负责根据 data 当前内容生成系统索引，并保留外部传入的 question/summary/image/custom 索引。

  数据的几种情况：

  1. 普通文本数据：有 q/a
    - q/a 拆成 default 文本索引。
    - 如果 collection 开启 imageIndex 且 embedding model 支持多模态：
      q/a 里的 markdown 图片链接会生成 imageEmbedding 图片向量索引。

  2. 纯图片数据：有 imageId，q 可以没有
    - 如果 embedding model 支持多模态：用 imageId 生成 imageEmbedding 图片向量索引。
    - 如果上游 VLM 已经生成 q，q 会继续生成 default 文本索引。
*/

/**
 * 数据条目的写操作入口。
 *
 * 这个类负责协调一条 dataset data 相关的多份存储：
 * - MongoDatasetData：主数据、Q/A、indexes、历史记录
 * - 向量库：每个 index 对应的向量与全文检索词项记录
 * - S3：图片数据的生命周期或删除
 *
 * 修改这些流程时要特别注意写入顺序，避免 Mongo 中的 index dataId 和向量库记录不一致。
 */
export class DatasetDataOperation {
  private readonly indexOperation: DatasetDataIndexOperation;

  constructor(private readonly model?: EmbeddingModelDataType) {
    this.indexOperation = new DatasetDataIndexOperation(model);
  }

  /** 向量生成后才进入提交边界；互斥校验也保护未经过 TypeScript 的调用方。 */
  private commitDataWrite({
    tx,
    commit,
    repos,
    fn
  }: {
    tx?: DbSession;
    commit?: CommitDatasetData;
    repos: DialectAwareRepoToken[];
    fn: (tx: DbSession) => Promise<void>;
  }) {
    if (tx && commit) throw new Error('tx and commit are mutually exclusive');
    if (commit) return commit(fn, repos);
    if (tx) return fn(tx);
    return runInTransaction(fn, withMongoCommitTimeout(repos));
  }

  /**
   * 正文写入后是否需要清空页码（必须在写事务内、锁集合之后调用）。
   * - 正文没变：不清原页码，不读库；
   * - 问题变了：原页码必然失效，直接清，不读库；
   * - 只改答案：QA 拆分集合的页码只跟随问题文本，保留；其它集合需读集合训练类型再决定（同一事务内读取）。
   */
  private async resolveClearPageRange({
    tx,
    teamId,
    collectionId,
    qChanged,
    isContentChanged
  }: {
    tx: DbSession;
    teamId: string;
    collectionId: string;
    qChanged: boolean;
    isContentChanged: boolean;
  }) {
    if (!isContentChanged) return false;
    if (qChanged) return true;
    const collectionTrainingType = (
      await injectRepo(DatasetCollectionRepoToken).findById({ id: collectionId, teamId, tx })
    )?.trainingType;
    return collectionTrainingType !== DatasetCollectionDataProcessModeEnum.qa;
  }

  /**
   * 创建一条 dataset data。
   *
   * 流程顺序：
   * 1. 根据 Q/A 和传入 indexes 生成最终索引列表
   * 2. 先写入向量库，拿到每条索引对应的 dataId
   * 3. 写入主数据和全文检索 token
   * 4. 如果图片来自 dataset S3 临时区，移除 TTL，避免被清理
   *
   * 主数据、Mongo 全文索引和图片 TTL 状态在同一个提交边界中写入。
   * 向量库不参与 Mongo 事务，事务失败产生的孤儿向量由一致性任务清理。
   */
  async create({
    teamId,
    tmbId,
    datasetId,
    collectionId,
    q,
    a,
    imageId,
    chunkIndex = 0,
    indexSize = 512,
    indexes,
    indexPrefix,
    embeddingModel,
    imageIndex,
    imageDescMap,
    metadata,
    imageUploadKeys,
    recordUsage,
    tx,
    commit
  }: CreateDatasetDataPropsType &
    DatasetDataWriteOptions & {
      recordUsage?: RecordVectorUsage;
      embeddingModel: EmbeddingModelDataType;
      indexSize?: number;
      imageIndex?: boolean;
      imageDescMap?: Record<string, string>;
      imageUploadKeys?: string[];
    }) {
    // 纯图片数据允许没有正文；音视频分块仅在默认索引构建时动态拼装时间与标题，库内 q 保持纯正文。
    const dataQ = q || '';
    const indexQ = formatMediaChunkContextText({ q: dataQ, metadata });

    if ((!dataQ && !imageId) || !datasetId || !collectionId || !embeddingModel) {
      return Promise.reject('q, datasetId, collectionId, embeddingModel is required');
    }

    const embModel = embeddingModel;
    indexSize = Math.min(embModel.config.maxToken, indexSize);

    // 系统索引和外部索引在这里统一规范化，确保后续向量写入的输入已去重、切分。
    const newIndexes = await this.indexOperation.formatIndexes({
      indexes,
      q: indexQ,
      a,
      imageId,
      imageIndex,
      indexSize,
      maxIndexSize: embModel.config.maxToken,
      indexPrefix
    });

    const synonymContext = serviceEnv.DATASET_SYNONYM_ENABLED
      ? await getDatasetSynonymTransformContext({ teamId, datasetId })
      : undefined;

    const {
      tokens,
      writingId,
      indexes: results
    } = await this.indexOperation.insertVectors({
      indexes: newIndexes,
      teamId,
      datasetId,
      collectionId,
      transformText: synonymContext?.transformText
    });

    const datasetDataRepo = injectRepo(DatasetDataRepoToken);
    const hasCreateS3Ttl =
      getChunkImageReferences([{ q: dataQ, a, imageId, indexes: results }]).size > 0 ||
      (Boolean(imageId) &&
        isS3ObjectKey(imageId, 'dataset') &&
        isAuthorizedDatasetFileS3Key({ key: imageId, datasetId }));
    const createRepos: DialectAwareRepoToken[] = [
      DatasetRepoToken,
      DatasetCollectionRepoToken,
      DatasetDataRepoToken,
      VectorTaskRepoToken,
      ...(recordUsage ? [UsageTaskRepoToken] : []),
      ...(hasCreateS3Ttl ? [S3TtlRepoToken] : []),
      ...(synonymContext ? [DatasetSynonymRepoToken] : [])
    ];

    // 主数据保存的是带 dataId 的 indexes，因此需要先完成向量写入。
    let insertId = '';
    await this.commitDataWrite({
      tx,
      commit,
      repos: createRepos,
      fn: async (activeTx) => {
        // 向量生成期间可能已删除文档。与分块一起写集合时间，阻止旧请求在清理后重新发布。
        const active = await injectRepo(DatasetCollectionRepoToken).touchForDataInsert({
          teamId,
          datasetId,
          collectionId,
          tx: activeTx
        });
        if (!active) throw DatasetErrEnum.unExistCollection;
        await lockDatasetCollectionForChunkWrite({
          vectorModelId: this.model?.modelId,
          teamId: String(teamId),
          datasetId: String(datasetId),
          collectionId: String(collectionId),
          tx: activeTx
        });
        const [created] = await datasetDataRepo.createMany({
          items: [
            {
              teamId: String(teamId),
              tmbId: String(tmbId),
              datasetId: String(datasetId),
              collectionId: String(collectionId),
              q: dataQ,
              a,
              imageId,
              imageDescMap,
              ...(metadata && { metadata }),
              chunkIndex,
              indexes: results,
              ...(synonymContext && { synonymVersion: synonymContext.version })
            }
          ],
          tx: activeTx
        });
        insertId = created._id;

        if (synonymContext && !(await synonymContext.isCurrent(activeTx))) {
          throw new Error('同义词配置已变化，请重试数据写入');
        }
        await persistChunkImageReferences({
          teamId: String(teamId),
          datasetId: String(datasetId),
          collectionId: String(collectionId),
          data: [{ q: dataQ, a, imageId, indexes: results }],
          imageUploadKeys,
          tx: activeTx
        });

        if (
          isS3ObjectKey(imageId, 'dataset') &&
          isAuthorizedDatasetFileS3Key({ key: imageId, datasetId })
        ) {
          await removeS3TTL({ key: imageId, bucketName: 'private', tx: activeTx });
        }
        await publishVectorChange({
          scope: { teamId, datasetId, collectionId },
          writingId,
          tx: activeTx
        });
        await recordUsage?.(tokens, activeTx);
      }
    });

    return {
      insertId,
      tokens
    };
  }

  /**
   * 按调用方传入的完整 indexes 更新数据。
   *
   * 这个路径用于“手动指定全部索引”的更新：调用方给出的 indexes 会和系统索引
   * 一起格式化后与当前 indexes 做 diff，新增/变更的索引重建向量，删除的索引清理旧向量。
   * 先刷新旧向量时间，再生成新向量、提交 data，最后删除旧向量；删除失败由 cron 尝试补偿。
   * 数据失败时强制替换全部向量，并在同一事务内清理失败任务，不能复用旧模型的同文索引。
   */
  async updateByIndexes({
    dataId,
    q,
    a,
    imageId,
    indexes,
    model,
    indexSize = 512,
    indexPrefix,
    imageIndex,
    metadata,
    forceRebuild = false,
    imageDescMap,
    imageUploadKeys,
    recordUsage,
    commit,
    waitForRateLimit
  }: UpdateDatasetDataByIndexesProps) {
    const embModel = model;

    if (!embModel) {
      return Promise.reject('Embedding model not found');
    }
    if (!Array.isArray(indexes)) return Promise.reject('indexes is required');

    const datasetDataRepo = injectRepo(DatasetDataRepoToken);
    const mongoData = await datasetDataRepo.findEditSnapshotById({ id: String(dataId) });
    if (!mongoData) return Promise.reject(DatasetErrEnum.unExistData);
    // Mongoose 文档上的引用字段运行时为 ObjectId，提前归一为 string 避免向下游向量库与缓存透传非字符串。
    const teamId = String(mongoData.teamId);
    const datasetId = String(mongoData.datasetId);
    const collectionId = String(mongoData.collectionId);
    // API 鉴权后可能已被重试接管；Worker 自带租约提交边界，不走手动编辑写保护。
    if (!commit) await assertDatasetDataWritable(mongoData);

    const isDocumentTraining = isDatasetDataDocumentWorkStatus(mongoData.indexStatus);
    const isFailed = isDatasetDataFailed(mongoData);
    // 整组更新会全量替换 indexes 并清除 draftIndexes；任一集合含高版本未知索引时中止，避免改写或丢弃。
    if (hasUnknownIndexType(mongoData.indexes) || hasUnknownIndexType(mongoData.draftIndexes)) {
      return Promise.reject('Unsupported dataset data index type cannot be updated');
    }
    // 获取新的索引组合：音视频分块在构建系统默认索引时统一结合元数据拼装时间与标题，库内 q 仍只存纯正文。
    const nextQ = q ?? mongoData.q ?? '';
    const nextA = a ?? mongoData.a ?? '';
    const nextImageId = imageId ?? mongoData.imageId;
    const effectiveMetadata = metadata !== undefined ? metadata : mongoData.metadata;
    const indexQ = formatMediaChunkContextText({ q: nextQ, metadata: effectiveMetadata });
    const formatIndexesResult = await this.indexOperation.formatIndexes({
      indexes,
      q: indexQ,
      a: nextA,
      imageId: nextImageId,
      imageIndex,
      indexSize,
      maxIndexSize: embModel.config.maxToken,
      indexPrefix
    });
    const synonymContext = serviceEnv.DATASET_SYNONYM_ENABLED
      ? await getDatasetSynonymTransformContext({
          teamId,
          datasetId
        })
      : undefined;

    // 把旧的 dataId 加到新的索引里
    const indexesWithExistingSystemIds = this.indexOperation.mergeExistingSystemIndexIds({
      currentIndexes: mongoData.indexes,
      nextSystemIndexes: formatIndexesResult
    });

    // patchResult 先保留旧 dataId；insertVectorForPatch 会为 create/update 项写入新向量并回填新 dataId。
    const patchResult = this.indexOperation.buildPatch({
      currentIndexes: mongoData.indexes,
      nextIndexes: indexesWithExistingSystemIds,
      isSameIndex: forceRebuild || isFailed ? () => false : undefined
    });

    // 对齐非 lean Mongoose 默认值：字段缺失时水合为当前时间，显式 null 与 BSON Date 原样保留。
    const updateTime = mongoData.updateTime === undefined ? new Date() : mongoData.updateTime;
    const { tokens, writingId } = await this.indexOperation.insertVectorForPatch({
      patchResult,
      teamId,
      datasetId,
      collectionId,
      transformText: synonymContext?.transformText,
      waitForRateLimit
    });
    const newIndexes = this.indexOperation.getWritablePatchIndexes(patchResult);
    const hasUpdateS3Ttl =
      getChunkImageReferences([{ q: nextQ, a: nextA, imageId: nextImageId, indexes: newIndexes }])
        .size > 0;
    // 页码失效判定在写事务内、lockDatasetCollectionForChunkWrite 之后进行（见 resolveClearPageRange）
    const updateRepos: DialectAwareRepoToken[] = [
      DatasetDataRepoToken,
      DatasetCollectionRepoToken,
      ...(!commit ? [DatasetRepoToken] : []),
      ...(!commit && isDocumentTraining ? [DatasetQaTrainingRepoToken] : []),
      VectorTaskRepoToken,
      ...(recordUsage ? [UsageTaskRepoToken] : []),
      ...(hasUpdateS3Ttl ? [S3TtlRepoToken] : []),
      ...(synonymContext ? [DatasetSynonymRepoToken] : [])
    ];
    await this.commitDataWrite({
      commit,
      repos: updateRepos,
      fn: async (tx) => {
        if (!commit) {
          await lockDatasetCollectionForChunkWrite({
            vectorModelId: this.model?.modelId,
            teamId,
            datasetId,
            collectionId,
            tx
          });
        }
        if (synonymContext?.isCurrent && !(await synonymContext.isCurrent(tx))) {
          throw new Error('同义词配置已变化，请重试索引更新');
        }
        const documentTraining =
          !commit && isDocumentTraining && (await touchDatasetTrainingRound(mongoData, tx));
        // 重试只改变状态、不更新 updateTime；失败修复还需校验状态，不能覆盖已恢复的任务。
        const qChanged = nextQ !== (mongoData.q ?? '');
        const isContentChanged = qChanged || nextA !== (mongoData.a ?? '');
        const clearPageRange = await this.resolveClearPageRange({
          tx,
          teamId,
          collectionId,
          qChanged,
          isContentChanged
        });
        const modifiedCount = await datasetDataRepo.updateContentAndIndexes({
          id: mongoData._id,
          q: nextQ,
          a: nextA,
          indexes: newIndexes,
          // 页码失效判定：QA 拆分集合只看问题是否变化（只改答案保留页码），普通分块按正文内容变化；
          // 与正文写入同一原子更新；只改 indexes 不清
          ...(clearPageRange ? { clearPageRange: true } : {}),
          ...(metadata !== undefined ? { metadata } : {}),
          ...(imageDescMap !== undefined ? { imageDescMap } : {}),
          ...(isContentChanged
            ? {
                history: [
                  { q: mongoData.q, a: mongoData.a, updateTime },
                  ...(mongoData.history?.slice(0, 9) ?? [])
                ]
              }
            : {}),
          expectedVectorIds: mongoData.vectorIds,
          expectedUpdateTime:
            synonymContext || isFailed ? updateTime : (mongoData.updateTime ?? null),
          ...(isFailed || isDocumentTraining ? { expectedIndexStatus: mongoData.indexStatus } : {}),
          ...(isDocumentTraining
            ? { expectedIndexErrorMode: isFailed ? ('error' as const) : ('notError' as const) }
            : {}),
          ...(synonymContext || isFailed
            ? {
                synonymVersion: synonymContext?.version ?? 0,
                clearSynonymRebuildingVersion: true
              }
            : {}),
          updateTime: new Date(),
          tx
        });
        if (modifiedCount !== 1) {
          throw new Error('数据已变化，请重试索引更新');
        }

        await persistChunkImageReferences({
          teamId,
          datasetId,
          collectionId,
          data: [{ q: nextQ, a: nextA, imageId: nextImageId, indexes: newIndexes }],
          imageUploadKeys,
          tx
        });

        await publishVectorChange({
          scope: { teamId, datasetId, collectionId },
          writingId,
          retired: mongoData.vectorIds,
          retained: newIndexes.map((index) => index.dataId),
          tx
        });
        if (documentTraining) await settleDatasetTrainingRoundAfterWrite(mongoData, tx);
        await recordUsage?.(tokens, tx);
      }
    });

    notifyDatasetCollectionUpdate({
      collectionId,
      datasetId,
      teamId
    });

    return {
      tokens
    };
  }

  /**
   * 仅用已存 indexes 重建向量和全文索引，不读取或修改 q/a、图片描述、历史记录。
   * 同义词重建复用转换输入未变化的向量；模型重建全量生成，不支持的图片由索引层跳过。
   * 新索引与任务完成原子提交，CAS 防止覆盖在途编辑；提交失败清理新向量，成功后清理旧向量。
   */
  async rebuildIndexes({
    dataId,
    commit,
    recordUsage,
    diffSynonym = false,
    waitForRateLimit
  }: RebuildDatasetDataIndexesProps) {
    // 1. 读取已存索引快照，保留 updateTime 用于提交时检查并发修改。
    const datasetDataRepo = injectRepo(DatasetDataRepoToken);
    const mongoData = await datasetDataRepo.findRebuildSnapshotById({ id: String(dataId) });
    if (!mongoData) return Promise.reject(DatasetErrEnum.unExistData);
    // 包含高版本未知只读索引时中止整组重建，避免将其改写或静默丢弃。
    if (hasUnknownIndexType(mongoData.indexes)) {
      return Promise.reject('Unsupported dataset data index type cannot be rebuilt');
    }
    const knownIndexes = mongoData.indexes.filter(
      (index): index is DatasetDataIndexItemType => index.type !== UNKNOWN_ENUM_VALUE
    );
    const teamId = String(mongoData.teamId);
    const datasetId = String(mongoData.datasetId);
    const collectionId = String(mongoData.collectionId);

    // 2. 获取本次向量化使用的词表快照；功能关闭时不查询同义词配置。
    const synonymContext = serviceEnv.DATASET_SYNONYM_ENABLED
      ? await getDatasetSynonymTransformContext({
          teamId,
          datasetId
        })
      : undefined;

    // 3. 仅在同义词差量重建时还原旧转换规则，用于比较实际 embedding 输入。
    const previousTransformText = await (async () => {
      if (!diffSynonym || !synonymContext) return;

      // 版本 0 明确表示未使用词表，旧向量直接基于原文生成。
      if (mongoData.synonymVersion === 0) return (text: string) => text;

      // 未记录版本或历史快照已被清理时，全量生成，不能猜测旧向量的输入。
      if (mongoData.synonymVersion === undefined) return;

      // 删除词表产生的空版本没有 mappings，但配置记录了它按原文索引，可安全差量比较。
      const previousConfig = await getCachedDatasetSynonymConfig({
        teamId,
        datasetId
      });
      if (previousConfig?.emptyVersions?.includes(mongoData.synonymVersion)) {
        return (text: string) => text;
      }

      const matcher = await getDatasetSynonymMatcher({
        teamId,
        datasetId,
        fileVersion: mongoData.synonymVersion
      });
      if (matcher.hasMappings) return (text: string) => matcher.transform(text).transformedText;
    })();

    // 4. 确定需要替换的索引和可复用的索引，此时 patch 中仍保留旧向量 ID。
    const patchResult = (() => {
      // 功能关闭或普通索引重建时，直接全量更新，不进入逐项 diff。
      if (!diffSynonym || !synonymContext) {
        return knownIndexes.map((index) => ({ type: 'update' as const, index: { ...index } }));
      }

      return this.indexOperation.buildPatch({
        currentIndexes: knownIndexes,
        nextIndexes: knownIndexes,
        isSameIndex: (current, next) => {
          // 同义词不会影响图片输入；其余索引比较实际送入 embedding 的文本。
          if (current.type === DatasetDataIndexTypeEnum.imageEmbedding) return true;
          return (
            !!previousTransformText &&
            previousTransformText(current.text) === synonymContext.transformText(next.text)
          );
        }
      });
    })();

    // 5. 只为变更项生成向量；索引层会将新 ID 回填到 patch，复用项保持不变。
    const { tokens, writingId } = await this.indexOperation.insertVectorForPatch({
      patchResult,
      teamId,
      datasetId,
      collectionId,
      transformText: synonymContext?.transformText,
      waitForRateLimit
    });

    // 6. 汇总最终索引。
    const indexes = this.indexOperation.getWritablePatchIndexes(patchResult);
    // 只有索引确实变化才算内容更新：差量重建时未受词表影响的索引会被复用，
    // 此时仅推进 synonymVersion，不刷新数据与集合的更新时间。
    const hasIndexChanges = patchResult.some(
      (item) =>
        item.type === 'delete' ||
        item.type === 'update' ||
        (item.type === 'create' && !item.skipped)
    );

    // 7. 校验词表和数据快照后，原子提交索引和任务完成状态。
    await this.commitDataWrite({
      commit,
      repos: [
        DatasetDataRepoToken,
        VectorTaskRepoToken,
        ...(recordUsage ? [UsageTaskRepoToken] : []),
        ...(synonymContext ? [DatasetSynonymRepoToken] : [])
      ],
      fn: async (tx) => {
        if (synonymContext && !(await synonymContext.isCurrent(tx))) {
          throw new Error('同义词配置已变化，请重试索引更新');
        }

        const matchedCount = await datasetDataRepo.updateRebuiltIndexes({
          id: mongoData._id,
          expectedVectorIds: mongoData.vectorIds,
          expectedUpdateTime: mongoData.updateTime ?? null,
          indexes,
          ...(hasIndexChanges ? { updateTime: new Date() } : {}),
          ...(synonymContext
            ? {
                synonymVersion: synonymContext.version,
                clearSynonymRebuildingVersion: true
              }
            : {}),
          tx
        });
        if (matchedCount !== 1) throw new Error('数据已变化，请重试索引更新');
        await publishVectorChange({
          scope: { teamId, datasetId, collectionId },
          writingId,
          retired: mongoData.vectorIds,
          retained: indexes.map((index) => index.dataId),
          tx
        });
        await recordUsage?.(tokens, tx);
      }
    });
    // 索引无变化时集合统计与更新时间都不变，无需投递去抖任务。
    if (hasIndexChanges) {
      notifyDatasetCollectionUpdate({
        teamId,
        datasetId,
        collectionId
      });
    }

    return { tokens };
  }

  /**
   * 保存正文/答案并重建系统索引；失败数据额外重算全部保留索引。
   *
   * 正常数据只替换 `default` / `imageEmbedding`，并基于数据库当前值保留外部索引，
   * 避免 custom、question、summary、image 等外部索引被格式化、去重或并发覆盖。
   * 首次训练或重建失败时，保留外部索引文本但替换全部向量；成功提交后清理失败任务，
   * 避免旧模型或旧同义词版本的外部索引被误标为已就绪。
   */
  async updateSystemIndexes({
    dataId,
    q,
    a,
    imageId,
    model,
    indexSize = 512,
    indexPrefix,
    imageIndex,
    metadata,
    imageUploadKeys,
    recordUsage
  }: UpdateDatasetDataSystemIndexesProps) {
    const datasetDataRepo = injectRepo(DatasetDataRepoToken);
    const mongoData = await datasetDataRepo.findEditSnapshotById({ id: String(dataId) });
    if (!mongoData) return Promise.reject(DatasetErrEnum.unExistData);
    const teamId = String(mongoData.teamId);
    const datasetId = String(mongoData.datasetId);
    const collectionId = String(mongoData.collectionId);
    await assertDatasetDataWritable(mongoData);

    const isDocumentTraining = isDatasetDataDocumentWorkStatus(mongoData.indexStatus);
    const isFailed = isDatasetDataFailed(mongoData);
    // 失败态手工保存会全量替换 indexes，且写入仓储总会清除 draftIndexes；任一将被覆盖或清除的集合含未知索引时中止。
    if (
      (isFailed && hasUnknownIndexType(mongoData.indexes)) ||
      hasUnknownIndexType(mongoData.draftIndexes)
    ) {
      return Promise.reject('Unsupported dataset data index type cannot be updated');
    }
    const embModel = model;
    const nextQ = q ?? mongoData.q ?? '';
    const nextA = a ?? mongoData.a ?? '';
    const nextImageId = imageId ?? mongoData.imageId;
    const effectiveMetadata = metadata !== undefined ? metadata : mongoData.metadata;
    const indexQ = formatMediaChunkContextText({ q: nextQ, metadata: effectiveMetadata });
    const synonymContext = serviceEnv.DATASET_SYNONYM_ENABLED
      ? await getDatasetSynonymTransformContext({
          teamId,
          datasetId
        })
      : undefined;
    indexSize = Math.min(embModel.config.maxToken, indexSize);

    const indexInput = {
      q: indexQ,
      a: nextA,
      imageId: nextImageId,
      imageIndex,
      indexSize,
      maxIndexSize: embModel.config.maxToken,
      indexPrefix
    };
    const getNextIndexes = async () => {
      // 首次训练的草稿还未过索引格式化，手工恢复时也按模型上限完整切分。
      if (isDatasetDataDocumentTrainingStatus(mongoData.indexStatus)) {
        return this.indexOperation.formatIndexes({
          ...indexInput,
          indexes: getDatasetDataExternalIndexes(mongoData.draftIndexes).map(({ type, text }) => ({
            type: type ?? DatasetDataIndexTypeEnum.custom,
            text
          }))
        });
      }
      const externalIndexes = isFailed
        ? getDatasetDataExternalIndexes(mongoData.indexes).map(({ type, text, dataId }) => ({
            type: type ?? DatasetDataIndexTypeEnum.custom,
            text,
            dataId
          }))
        : [];
      // 系统索引文本没变化时复用旧 dataId。
      const nextSystemIndexes = this.indexOperation.mergeExistingSystemIndexIds({
        currentIndexes: mongoData.indexes,
        nextSystemIndexes: await this.indexOperation.getSystemIndexes(indexInput)
      });
      return [...externalIndexes, ...nextSystemIndexes];
    };

    const patchResult = this.indexOperation.buildPatch({
      currentIndexes: mongoData.indexes,
      nextIndexes: await getNextIndexes(),
      currentIndexFilter: isFailed
        ? undefined
        : (index) => isDatasetDataSystemIndexType(index.type),
      isSameIndex: isFailed
        ? () => false
        : (current, next) => current.text === next.text && current.type === next.type
    });
    // 对齐非 lean Mongoose 默认值：字段缺失时水合为当前时间，显式 null 与 BSON Date 原样保留。
    const updateTime = mongoData.updateTime === undefined ? new Date() : mongoData.updateTime;
    const qChanged = nextQ !== (mongoData.q ?? '');
    const isDataChanged = qChanged || nextA !== (mongoData.a ?? '');
    const { tokens, writingId } = await this.indexOperation.insertVectorForPatch({
      patchResult,
      teamId,
      datasetId,
      collectionId,
      transformText: synonymContext?.transformText
    });
    const nextIndexes = this.indexOperation.getWritablePatchIndexes(patchResult);
    const expectedMergedIndexes = isFailed
      ? nextIndexes
      : [
          ...mongoData.indexes.filter((index) => !isDatasetDataSystemIndexType(index.type)),
          ...nextIndexes
        ];
    const hasSystemUpdateS3Ttl =
      getChunkImageReferences([
        { q: nextQ, a: nextA, imageId: nextImageId, indexes: expectedMergedIndexes }
      ]).size > 0;
    const systemUpdateRepos: DialectAwareRepoToken[] = [
      DatasetRepoToken,
      DatasetCollectionRepoToken,
      DatasetDataRepoToken,
      ...(isDocumentTraining ? [DatasetQaTrainingRepoToken] : []),
      VectorTaskRepoToken,
      ...(recordUsage ? [UsageTaskRepoToken] : []),
      ...(hasSystemUpdateS3Ttl ? [S3TtlRepoToken] : []),
      ...(synonymContext ? [DatasetSynonymRepoToken] : [])
    ];
    await runInTransaction(async (tx) => {
      await lockDatasetCollectionForChunkWrite({
        vectorModelId: this.model?.modelId,
        teamId,
        datasetId,
        collectionId,
        tx
      });
      if (synonymContext?.isCurrent && !(await synonymContext.isCurrent(tx))) {
        throw new Error('同义词配置已变化，请重试索引更新');
      }
      // 手工新增会前插索引并更新分块时间。事务重试时也重新读取，只允许合并这类变化。
      const current = await datasetDataRepo.findEditSnapshotById({ id: mongoData._id, tx });
      if (!current) throw new Error('数据已变化，请重试索引更新');
      const appendedCount = current.indexes.length - mongoData.indexes.length;
      const additions = current.indexes.slice(0, Math.max(0, appendedCount));
      const canMerge =
        !isFailed &&
        !isDocumentTraining &&
        additions.length > 0 &&
        additions.every((index) => !isDatasetDataSystemIndexType(index.type));
      const expected = canMerge
        ? {
            ...mongoData,
            updateTime: current.updateTime,
            indexes: [...additions, ...mongoData.indexes],
            vectorIds: [...additions.map((index) => index.dataId), ...mongoData.vectorIds]
          }
        : mongoData;
      // 正文、历史、系统引用、训练状态等必须保持原样，包括时间戳相同的写入。
      if (!isDeepStrictEqual(current, expected)) throw new Error('数据已变化，请重试索引更新');
      if (
        canMerge &&
        !hasSystemUpdateS3Ttl &&
        getChunkImageReferences([{ indexes: additions }]).size > 0
      ) {
        // 并发前插的自定义索引新增了 chunk image；重试时重算 repos 并声明 S3TtlRepoToken。
        throw new Error('数据已变化，请重试索引更新');
      }
      const expectedTime = canMerge
        ? (current.updateTime ?? null)
        : synonymContext || isFailed
          ? updateTime
          : (mongoData.updateTime ?? null);

      const documentTraining =
        isDocumentTraining && (await touchDatasetTrainingRound(mongoData, tx));
      // 页码失效判定必须在事务内、锁集合之后（见 resolveClearPageRange）
      const clearPageRange = await this.resolveClearPageRange({
        tx,
        teamId,
        collectionId,
        qChanged,
        isContentChanged: isDataChanged
      });
      const modifiedCount = await datasetDataRepo.updateSystemIndexesAndContent({
        id: mongoData._id,
        q: nextQ,
        a: nextA,
        ...(metadata !== undefined ? { metadata } : {}),
        // 正文真变了才清页码（与正文写入同一原子更新）；只改 indexes 不清
        ...(clearPageRange ? { clearPageRange: true } : {}),
        ...(isDataChanged
          ? {
              history: [
                {
                  q: mongoData.q,
                  a: mongoData.a,
                  updateTime: canMerge ? (current.updateTime ?? updateTime) : updateTime
                },
                ...(mongoData.history?.slice(0, 9) || [])
              ]
            }
          : {}),
        replaceAllIndexes: isFailed,
        nextIndexes,
        expectedVectorIds: isFailed ? mongoData.vectorIds : mongoData.systemVectorIds,
        expectedUpdateTime: expectedTime,
        ...(isFailed ? { expectedIndexStatus: mongoData.indexStatus } : {}),
        ...(isDocumentTraining ? { requireIndexError: true } : {}),
        ...(synonymContext || isFailed
          ? {
              synonymVersion: synonymContext?.version ?? 0,
              clearSynonymRebuildingVersion: true
            }
          : {}),
        updateTime: new Date(),
        tx
      });
      if (modifiedCount !== 1) {
        throw new Error('数据已变化，请重试索引更新');
      }

      await persistChunkImageReferences({
        teamId,
        datasetId,
        collectionId,
        data: [
          {
            q: nextQ,
            a: nextA,
            imageId: nextImageId,
            indexes: isFailed
              ? nextIndexes
              : [
                  ...current.indexes.filter((index) => !isDatasetDataSystemIndexType(index.type)),
                  ...nextIndexes
                ]
          }
        ],
        imageUploadKeys,
        tx
      });

      await publishVectorChange({
        scope: { teamId, datasetId, collectionId },
        writingId,
        retired: isFailed ? mongoData.vectorIds : mongoData.systemVectorIds,
        retained: nextIndexes.map((index) => index.dataId),
        tx
      });
      if (documentTraining) await settleDatasetTrainingRoundAfterWrite(mongoData, tx);
      await recordUsage?.(tokens, tx);
    }, withMongoCommitTimeout(systemUpdateRepos));

    notifyDatasetCollectionUpdate({
      collectionId,
      datasetId,
      teamId
    });

    return {
      tokens
    };
  }

  /**
   * 删除一条 dataset data 以及所有派生资源。
   *
   * 删除范围包含主数据、图片文件和向量记录（含同行全文索引）。图片 key 需要先校验，
   * 防止误删非 dataset 来源的 S3 对象。
   */
  async delete(data: DeleteDatasetDataProps, tx?: DbSession) {
    const hasDeleteS3Ttl = isDeletableDatasetImageKey(data.imageId, data.datasetId);
    await this.commitDataWrite({
      tx,
      repos: [
        DatasetRepoToken,
        DatasetCollectionRepoToken,
        DatasetDataRepoToken,
        DatasetQaTrainingRepoToken,
        VectorTaskRepoToken,
        ...(hasDeleteS3Ttl ? [S3TtlRepoToken] : [])
      ],
      fn: async (activeTx) => {
        if (!tx) {
          await lockDatasetCollectionForChunkWrite({
            vectorModelId: this.model?.modelId,
            teamId: String(data.teamId),
            datasetId: String(data.datasetId),
            collectionId: String(data.collectionId),
            tx: activeTx
          });
        }
        const current = await injectRepo(DatasetDataRepoToken).findRebuildSnapshotById({
          id: String(data.id),
          tx: activeTx
        });
        if (!current) return;
        if (
          current.teamId !== String(data.teamId) ||
          current.datasetId !== String(data.datasetId) ||
          current.collectionId !== String(data.collectionId)
        )
          throw new Error('Dataset data scope changed');
        const inTraining = await touchDatasetTrainingRound(data, activeTx);
        await injectRepo(DatasetDataRepoToken).deleteById({ id: String(data.id), tx: activeTx });

        // 主数据删除同事务内预约 S3 延迟删除，由清理任务异步回收；
        // 避免事务未提交前直接投递 S3 删除导致回滚后图片 404，且仅处理归属于当前 dataset 的 key。
        if (data.imageId && isDeletableDatasetImageKey(data.imageId, data.datasetId)) {
          await scheduleS3Deletion({
            key: data.imageId,
            bucketName: 'private',
            tx: activeTx
          });
        }

        await publishVectorChange({
          scope: current,
          retired: current.vectorIds,
          tx: activeTx
        });
        if (inTraining) await settleDatasetTrainingRoundAfterWrite(data, activeTx);
      }
    });

    notifyDatasetCollectionUpdate({
      collectionId: data.collectionId,
      datasetId: data.datasetId,
      teamId: data.teamId
    });
  }
}

/**
 * 创建 dataset data 的服务函数。
 * 可复用调用方 session，或由调用方通过 commit 回调组合其他记录的原子提交。
 */
export const createDatasetData = async (
  props: CreateDatasetDataPropsType &
    DatasetDataWriteOptions & {
      recordUsage?: RecordVectorUsage;
      embeddingModel: EmbeddingModelDataType;
      indexSize?: number;
      imageIndex?: boolean;
      imageDescMap?: Record<string, string>;
      imageUploadKeys?: string[];
    }
) => {
  return new DatasetDataOperation(props.embeddingModel).create(props);
};

/**
 * 按完整 indexes 更新 dataset data。
 * 适用于调用方显式提交整组索引的场景。
 */
export const updateDatasetDataByIndexes = async (props: UpdateDatasetDataByIndexesProps) => {
  return new DatasetDataOperation(props.model).updateByIndexes(props);
};

/** 重新向量化 data 中已存的 indexes；正文和索引生成策略不参与 rebuild。 */
export const rebuildDatasetDataIndexes = async (props: RebuildDatasetDataIndexesProps) => {
  return new DatasetDataOperation(props.model).rebuildIndexes(props);
};

/**
 * 根据数据内容更新系统索引，同时保留外部索引。
 * 系统索引包含 default 文本索引和 imageEmbedding 图片向量索引。
 */
export const updateDatasetDataSystemIndexes = async (
  props: UpdateDatasetDataSystemIndexesProps
) => {
  return new DatasetDataOperation(props.model).updateSystemIndexes(props);
};

/**
 * 删除 dataset data 及其全文索引、图片和向量等派生资源。
 */
export const deleteDatasetData = async (data: DeleteDatasetDataProps, tx?: DbSession) => {
  return new DatasetDataOperation().delete(data, tx);
};
