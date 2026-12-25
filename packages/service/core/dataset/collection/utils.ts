import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { isProVersion } from '../../../common/system/constants';
import { updateApiFileCollectionSyncMetadata } from './entity';
import { getLogger, LogCategories } from '../../../common/logger';
import type { DbSession } from '@fastgpt/dal/db/types';
import { runInTransaction, withMongoCommitTimeout } from '@fastgpt/dal/db/transaction';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbTransactionConflictError,
  isDbTransactionOutcomeUnknownError,
  isDbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type {
  DatasetCollectionBasicMetaDTO,
  DatasetCollectionDeleteDetailDTO,
  DatasetCollectionDTO,
  DatasetCollectionIdDatasetDTO
} from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { DatasetCollectionTagV2RepoToken } from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { DatasetQaTrainingRepoToken } from '@fastgpt/dal/db/repos/datasetQaTraining/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { UsageRepoToken } from '@fastgpt/dal/db/repos/usage/repo';
import { UsageItemRepoToken } from '@fastgpt/dal/db/repos/usageItem/repo';
import { datasetCollectionTagService } from '../tag/service';
import {
  type CollectionTagLabelType,
  type CollectionTagValueType,
  type CollectionWithDatasetEntityType,
  type DatasetCollectionTagType,
  type DatasetCollectionTagTypeRead
} from '@fastgpt/global/core/dataset/type';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import {
  DEFAULT_TAG,
  DatasetCollectionDataProcessModeEnum,
  DatasetCollectionSyncResultEnum,
  DatasetCollectionTagTypeEnum,
  DatasetCollectionTypeEnum,
  DatasetSourceReadTypeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import { ApiHttpError } from '../../../common/http/apiError';
import { getS3DatasetSource } from '../../../common/s3/sources/dataset';
import { scheduleS3Deletion } from '../../../common/s3/utils';
import { scheduleParseRawTextDeletion } from '../training/mongo/progress';
import { getTeamModelHandle } from '../../ai/model/catalog/service';
import { getDatasetModelReference } from '../model';
import { readDatasetSourceRawText } from '../read';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { resolveCollectionSubtreeNodeView } from './controller';
import { ensureDatasetCollectionTraining } from '../training/orchestration';
import {
  enqueueDatasetTrainingBatch,
  settleDatasetTrainingRoundAfterWrite
} from '../training/runtime';
import { collectionCanSync } from '@fastgpt/global/core/dataset/collection/utils';
import { normalizeApiFileUpdateTime } from '@fastgpt/global/core/dataset/apiDataset/utils';
import {
  API_FILE_UPDATE_TIME_METADATA_KEY,
  API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY,
  buildApiFileUpdateTimeMetadata,
  canSkipApiFileContentSync,
  canSyncApiFileByUpdateTime,
  type ApiFileUpdateTimeState
} from '../apiDataset/utils';
import { getApiDatasetRequest } from '../apiDataset/index';

const logger = getLogger(LogCategories.MODULE.DATASET);

/**
 * get all collection by top collectionId
 */
export async function findCollectionAndChild(params: {
  teamId: string;
  datasetId: string;
  collectionId: string;
  fields: '_id teamId name type datasetId fileId metadata parentId apiFileId apiFileParentId';
}): Promise<DatasetCollectionDeleteDetailDTO[]>;
export async function findCollectionAndChild(params: {
  teamId: string;
  datasetId: string;
  collectionId: string;
  fields?: '_id parentId name metadata';
}): Promise<DatasetCollectionBasicMetaDTO[]>;
export async function findCollectionAndChild(params: {
  teamId: string;
  datasetId: string;
  collectionId: string;
  fields?: string;
}): Promise<
  Array<
    | DatasetCollectionIdDatasetDTO
    | DatasetCollectionBasicMetaDTO
    | DatasetCollectionDeleteDetailDTO
    | DatasetCollectionDTO
  >
>;
export async function findCollectionAndChild({
  teamId,
  datasetId,
  collectionId,
  fields = '_id parentId name metadata'
}: {
  teamId: string;
  datasetId: string;
  collectionId: string;
  fields?: string;
}): Promise<
  Array<
    | DatasetCollectionIdDatasetDTO
    | DatasetCollectionBasicMetaDTO
    | DatasetCollectionDeleteDetailDTO
    | DatasetCollectionDTO
  >
> {
  const collectionRepo = injectRepo(DatasetCollectionRepoToken);
  const normalizedTeamId = String(teamId);
  const normalizedDatasetId = String(datasetId);
  const normalizedCollectionId = String(collectionId);
  const view = resolveCollectionSubtreeNodeView(fields);

  async function find(id: string) {
    // find children
    const children = await collectionRepo.listSubtreeNodesByParent({
      teamId: normalizedTeamId,
      datasetId: normalizedDatasetId,
      parentId: id,
      view
    });

    let collections: Array<
      | DatasetCollectionIdDatasetDTO
      | DatasetCollectionBasicMetaDTO
      | DatasetCollectionDeleteDetailDTO
      | DatasetCollectionDTO
    > = children;

    for (const child of children) {
      const grandChildrenIds = await find(child._id);
      collections = collections.concat(grandChildrenIds);
    }

    return collections;
  }
  const [collection, childCollections] = await Promise.all([
    collectionRepo.findSubtreeNodeById({ id: normalizedCollectionId, view }),
    find(normalizedCollectionId)
  ]);

  if (!collection) {
    return Promise.reject('Collection not found');
  }

  return [collection, ...childCollections];
}

export function getCollectionUpdateTime({ name, time }: { time?: Date; name: string }) {
  if (time) return time;
  if (name.startsWith('手动') || ['manual', 'mark'].includes(name)) return new Date('2999/9/9');
  return new Date();
}

export const validateDatasetTagValue = ({
  tagType,
  value
}: {
  tagType?: DatasetCollectionTagType | DatasetCollectionTagTypeRead;
  value: string | number | string[];
}): DatasetErrEnum | undefined => {
  return validateAndNormalizeTagValue({ tagType, value }).error;
};

/**
 * 校验并规范化单个标签值，返回可直接持久化的 value。
 * - number/datetime：统一按 number 存储（字符串转 number、datetime 按 UTC 毫秒时间戳校验）
 * - string/array：仅校验，值原样返回
 * - 未知或高版本标签类型 fail-closed 拒绝，避免误按数字解析并写入脏值
 * Collection 创建路径与 fastgpt-pro 标签值写路径共用，保证两条写链路存储格式一致
 */
export const validateAndNormalizeTagValue = ({
  tagType,
  value
}: {
  tagType?: DatasetCollectionTagType | DatasetCollectionTagTypeRead;
  value: string | number | string[];
}): { value: string | number | string[]; error?: DatasetErrEnum } => {
  const type = tagType ?? 'string';

  if (type === 'string') {
    const error = typeof value !== 'string' || value.length > 256;
    return error ? { value, error: DatasetErrEnum.tagValueInvalid } : { value };
  }
  if (type === 'array') {
    const error =
      !Array.isArray(value) ||
      value.length > 64 ||
      value.some((item) => typeof item !== 'string' || item.length > 256);
    return error ? { value, error: DatasetErrEnum.arrayTagValueInvalid } : { value };
  }
  if (type !== 'number' && type !== 'datetime') {
    return { value, error: DatasetErrEnum.tagValueInvalid };
  }

  if (typeof value === 'string' && value.trim() === '') {
    return { value, error: DatasetErrEnum.tagValueInvalid };
  }
  const numericValue =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(numericValue)) {
    return { value, error: DatasetErrEnum.tagValueInvalid };
  }
  if (type === 'datetime' && Number.isNaN(new Date(numericValue).getTime())) {
    return { value, error: DatasetErrEnum.tagValueDatetimeInvalid };
  }

  return { value: numericValue };
};

const isSameTagValue = (a: string | number | string[], b: string | number | string[]): boolean => {
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    const bSet = new Set(b);
    return a.every((item) => bSet.has(item));
  }
  return a === b;
};

/**
 * 同一 tagId 去重：值相同去重，值冲突拒绝整个批量操作。
 * 所有标签值写入路径（Collection 创建/更新、Pro setCollectionTags/batchSetCollectionTags）复用此逻辑
 */
export const deduplicateTagValues = async (
  tags: CollectionTagValueType[]
): Promise<CollectionTagValueType[]> => {
  const seen = new Map<string, string | number | string[]>();
  const deduped: CollectionTagValueType[] = [];
  for (const t of tags) {
    const normalizedTagId = normalizeEntityId(String(t.tagId));
    if (seen.has(normalizedTagId)) {
      if (!isSameTagValue(seen.get(normalizedTagId)!, t.value)) {
        throw DatasetErrEnum.tagValueInvalid;
      }
    } else {
      seen.set(normalizedTagId, t.value);
      deduped.push({ ...t, tagId: normalizedTagId });
    }
  }
  return deduped;
};

/**
 * 查找或创建旧字符串标签的承载记录，只按 fromMigration 定位。
 * default_tag 只是首次创建时使用的普通名称，不参与后续身份判断。
 */
export async function ensureDatasetTagMigrationCarrier({
  datasetId,
  teamId,
  tx
}: {
  datasetId: string;
  teamId: string;
  tx?: DbSession;
}) {
  const datasetCollectionTagV2Repo = injectRepo(DatasetCollectionTagV2RepoToken);
  const findDefaultTag = async (session?: DbSession) => {
    const carrier = await datasetCollectionTagV2Repo.findMigrationCarrier({
      teamId,
      datasetId,
      tx: session
    });
    if (carrier && carrier.tagType !== DatasetCollectionTagTypeEnum.array) {
      throw DatasetErrEnum.tagValueInvalid;
    }
    return carrier;
  };

  const existing = await findDefaultTag(tx);
  if (existing) return existing;

  const initialOptions = await datasetCollectionTagService.listLegacyTagNames({
    teamId,
    datasetId,
    tx
  });

  try {
    return await datasetCollectionTagV2Repo.create({
      teamId,
      datasetId,
      tag: DEFAULT_TAG,
      tagType: DatasetCollectionTagTypeEnum.array,
      options: initialOptions,
      fromMigration: true,
      tx
    });
  } catch (error) {
    if (!isDbUniqueConflictError(error)) throw error;
    // 事务内发生唯一冲突后禁止复用已中止事务，统一无事务回查承载记录。
    const raced = await findDefaultTag();
    if (raced) {
      if (tx !== undefined) {
        throw new DbTransactionConflictError(error);
      }
      return raced;
    }
    throw error;
  }
}

/**
 * 统一解析 collection 创建时的 tags 入参：
 * - string 元素（旧格式标签名）→ 归并到 v2 表 default_tag array 标签
 * - {tag, value} 元素 → 查找 v2 表标签并校验值类型，返回 {tagId, value}
 *
 * 返回值可直接写入 collection.tags 字段存储。
 * 同一 tagId 多条输入：值相同去重，值冲突拒绝整个操作。
 */
export const createOrGetCollectionTags = async ({
  tags,
  datasetId,
  teamId,
  tx
}: {
  tags?: CollectionTagLabelType[];
  datasetId: string;
  teamId: string;
  tx?: DbSession;
}): Promise<CollectionTagValueType[] | undefined> => {
  if (!tags) return undefined;
  if (tags.length === 0) return [];

  const stringNames = tags.filter((item): item is string => typeof item === 'string');
  const objectInputs = tags.filter(
    (item): item is { tag: string; value: string | number | string[] } => typeof item !== 'string'
  );

  const trimmedStringNames = stringNames.map((name) => name.trim());
  if (trimmedStringNames.some((name) => !name)) throw DatasetErrEnum.tagNameEmpty;

  const tagNames = objectInputs.map((item) => item.tag.trim());
  if (tagNames.some((name) => !name)) throw DatasetErrEnum.tagNameEmpty;

  const datasetCollectionTagV2Repo = injectRepo(DatasetCollectionTagV2RepoToken);
  const tagDefinitions = tagNames.length
    ? await datasetCollectionTagV2Repo.findByNames({
        teamId,
        datasetId,
        tags: tagNames,
        tx
      })
    : [];
  const tagDefinitionMap = new Map(tagDefinitions.map((tag) => [tag.tag, tag]));

  const normalizedObjectInputs = objectInputs.map((input) => {
    const tagDoc = tagDefinitionMap.get(input.tag.trim());
    if (!tagDoc) {
      return { value: input.value, error: DatasetErrEnum.tagNotExist };
    }
    const tagType = tagDoc.tagType ?? 'string';
    const { value, error } = validateAndNormalizeTagValue({ tagType, value: input.value });
    return {
      tagId: String(tagDoc._id),
      value,
      error
    };
  });

  for (const { error } of normalizedObjectInputs) {
    if (error) throw error;
  }

  const defaultValues: string[] = [...new Set(trimmedStringNames)];

  const result: CollectionTagValueType[] = [];

  if (defaultValues.length > 0) {
    const defaultTag = await ensureDatasetTagMigrationCarrier({ datasetId, teamId, tx });
    const uniqueDefaultValues = [...new Set(defaultValues)];
    result.push({ tagId: String(defaultTag._id), value: uniqueDefaultValues });
    await datasetCollectionTagV2Repo.addOptions({
      id: String(defaultTag._id),
      teamId,
      datasetId,
      options: uniqueDefaultValues,
      tx
    });
  }

  result.push(...normalizedObjectInputs.map(({ tagId, value }) => ({ tagId: tagId!, value })));

  return deduplicateTagValues(result);
};

/**
 * 将 collection 的 tags（混合格式）解析为可重入的输入格式
 * - 旧格式 ObjectId → 标签名（如 "safety"）
 * - 新格式 {tagId, value} → {tag: 标签名, value}（如 {tag: "safety", value: "A"}）
 *
 * 输出结果可作为 createOrGetCollectionTags 的 tags 参数，用于同步、重建等场景
 */
export const collectionTagsToTagLabel = async ({
  datasetId,
  tags,
  tx,
  useReadReplica
}: {
  datasetId: string;
  tags?: (string | CollectionTagValueType)[];
  tx?: DbSession;
  useReadReplica?: boolean;
}): Promise<CollectionTagLabelType[] | undefined> => {
  if (!tags) return undefined;
  if (tags.length === 0) return [];

  const tagIds = tags.map((tag) => (typeof tag === 'string' ? tag : tag.tagId));
  const datasetCollectionTagV2Repo = injectRepo(DatasetCollectionTagV2RepoToken);
  // 事务内写前解析强制禁用从库读，避免主从复制延迟窗口漏读刚创建的标签。
  const collectionTags = await datasetCollectionTagV2Repo.findNamesByDatasetAndIds({
    datasetId,
    ids: tagIds,
    ...(tx ? { tx } : {}),
    useReadReplica: tx ? false : (useReadReplica ?? true)
  });
  const tagsMap = new Map<string, string>();
  collectionTags.forEach((tag) => {
    tagsMap.set(String(tag._id), tag.tag);
  });

  return tags
    .map((tag) => {
      if (typeof tag === 'string') {
        const tagName = tagsMap.get(normalizeEntityId(tag));
        return tagName ?? null;
      }
      const tagName = tagsMap.get(normalizeEntityId(String(tag.tagId)));
      return tagName ? { tag: tagName, value: tag.value } : null;
    })
    .filter((item): item is CollectionTagLabelType => item !== null);
};

/**
 * 重新拉取正文并与本地 hash 比对；正文变化时提交异步重解析，否则只做改名/时间回填。
 * 自定义 API 文件库先用远端 updateTime 预筛，命中时完全不拉正文；
 * 未命中或时间不可信时才读正文（强制绕过缓存），由正文哈希决定是否重建。
 */
export const syncCollection = async (
  collection: CollectionWithDatasetEntityType,
  options?: {
    /** 调用方（如 Pro 整站爬虫）已抓取的正文与标题；提供时直接复用，不重复请求远端源站。 */
    prefetchedSource?: {
      rawText: string;
      title?: string;
    };
    /** 每日同步从远端列表带入的修改时间原始值；缺省时手动路径可补查一次详情 */
    apiFileUpdateTime?: string;
    /** 每日同步逐文件关闭详情请求；手动单集合同步默认允许 best-effort 补查 */
    useRemoteDetail?: boolean;
  }
) => {
  const dataset = collection.dataset;

  if (!collectionCanSync(collection.type)) {
    return Promise.reject(DatasetErrEnum.notSupportSync);
  }

  const teamId = String(collection.teamId);
  const datasetId = String(collection.datasetId);
  const collectionId = String(collection._id);
  const collectionRepo = injectRepo(DatasetCollectionRepoToken);

  // 预筛只适用于自定义 API 文件库；详情查询是尽力而为，失败退回正文哈希
  const apiFileDetail = await (async (): Promise<
    { updateTime?: string; name?: string } | undefined
  > => {
    if (
      collection.type !== DatasetCollectionTypeEnum.apiFile ||
      !canSyncApiFileByUpdateTime(dataset.apiDatasetServer)
    )
      return undefined;
    const optionUpdateTime = normalizeApiFileUpdateTime(options?.apiFileUpdateTime);
    if (optionUpdateTime !== undefined) return { updateTime: optionUpdateTime };
    if (options?.useRemoteDetail === false || !collection.apiFileId) return undefined;
    try {
      const request = await getApiDatasetRequest(dataset.apiDatasetServer);
      const detail = await request.getFileDetail({ apiFileId: collection.apiFileId });
      return detail.success
        ? {
            updateTime: normalizeApiFileUpdateTime(detail.data.updateTime),
            name: detail.data.name
          }
        : undefined;
    } catch {
      return undefined;
    }
  })();
  const apiFileUpdateTime = apiFileDetail?.updateTime;

  // 预筛命中与未命中路径各自在收敛前读取最新快照，事务内仍会复核重训状态。
  const readSyncTarget = async (tx?: DbSession) => {
    const doc = await collectionRepo.findById({ id: collectionId, teamId, tx });
    if (!doc) throw DatasetErrEnum.unExistCollection;
    if (doc.training?.parse?.retrainSettings) {
      throw new ApiHttpError(409, i18nT('dataset:retrain_pending_sync'));
    }
    return doc;
  };

  if (
    canSkipApiFileContentSync({
      collection,
      apiDatasetServer: dataset.apiDatasetServer,
      remoteUpdateTime: apiFileUpdateTime
    })
  ) {
    const latestSnapshot = await readSyncTarget();
    if (
      canSkipApiFileContentSync({
        collection: latestSnapshot,
        apiDatasetServer: dataset.apiDatasetServer,
        remoteUpdateTime: apiFileUpdateTime
      })
    ) {
      // 详情已拿到远端名称：命中跳过时也要完成改名，仍然不读正文
      const renameTo =
        apiFileDetail?.name && latestSnapshot.name !== apiFileDetail.name
          ? apiFileDetail.name
          : undefined;
      if (renameTo === undefined) {
        return DatasetCollectionSyncResultEnum.sameRaw;
      }
      const renamed = await runInTransaction(
        async (tx) => {
          const latest = await readSyncTarget(tx);
          if (
            !canSkipApiFileContentSync({
              collection: latest,
              apiDatasetServer: dataset.apiDatasetServer,
              remoteUpdateTime: apiFileUpdateTime
            })
          ) {
            return false;
          }
          if (latest.name === renameTo) return true;
          await updateApiFileCollectionSyncMetadata({
            collectionId,
            name: renameTo,
            tx
          });
          return true;
        },
        withMongoCommitTimeout([DatasetCollectionRepoToken])
      );
      if (renamed) {
        return DatasetCollectionSyncResultEnum.success;
      }
    }
  }

  // 来源身份只能取自本次同步的 dataset 快照：同步途中改配置时，旧任务写出的标记仍属于旧来源，
  // 下一轮预筛会按来源不符自动失效，不能在这里重新读库取最新配置。
  const apiFileUpdateTimeMetadata = buildApiFileUpdateTimeMetadata(
    dataset.apiDatasetServer,
    apiFileUpdateTime
  );

  // Get new text
  const { title, rawText } = options?.prefetchedSource
    ? {
        title: options.prefetchedSource.title ?? '',
        rawText: options.prefetchedSource.rawText
      }
    : await (async () => {
        const sourceReadType = (() => {
          if (collection.type === DatasetCollectionTypeEnum.link) {
            if (!collection.rawLink) return Promise.reject('rawLink is missing');
            return {
              type: DatasetSourceReadTypeEnum.link,
              sourceId: collection.rawLink,
              selector: collection.metadata?.webPageSelector
            };
          }

          const sourceId = collection.apiFileId;

          if (!sourceId) return Promise.reject('apiFileId is missing');

          return {
            type: DatasetSourceReadTypeEnum.apiFile,
            sourceId,
            apiDatasetServer: dataset.apiDatasetServer
          };
        })();

        return readDatasetSourceRawText({
          teamId: collection.teamId,
          tmbId: collection.tmbId,
          datasetId: collection.datasetId,
          ...(await sourceReadType),
          // 同步必须拿最新正文：预览链接可能不变但内容已换，命中旧缓存会把新版本误判为未变化
          allowRawTextCache: false
        });
      })();

  if (!rawText) {
    return DatasetCollectionSyncResultEnum.failed;
  }

  // 拉正文期间也可能启动手动重训；先读下载后的权威快照，避免按旧快照直接改名或回填。
  const currentSnapshot = await readSyncTarget();
  const hashRawText = hashStr(rawText);

  // 只有正文已成功索引（有 hashRawText）且与本次正文一致时才推进远端时间，
  // 否则（如在途转正文、解析失败）下一轮仍会重新拉取正文
  const confirmedApiFileUpdateTime = (doc: DatasetCollectionDTO) =>
    collection.type === DatasetCollectionTypeEnum.apiFile &&
    doc.hashRawText &&
    !doc.parseIncomplete &&
    doc.hashRawText === hashRawText
      ? apiFileUpdateTimeMetadata
      : undefined;

  // 仅更新标题与已确认的远端时间标记（无正文重建时共用）。
  const updateTitleIfChanged = async ({
    latest,
    tx,
    apiFileUpdateTime
  }: {
    latest: DatasetCollectionDTO;
    tx?: DbSession;
    apiFileUpdateTime?: ApiFileUpdateTimeState;
  }): Promise<DatasetCollectionSyncResultEnum> => {
    const renameTo = title && latest.name !== title ? title : undefined;
    if (renameTo === undefined && apiFileUpdateTime === undefined) {
      return DatasetCollectionSyncResultEnum.sameRaw;
    }
    await updateApiFileCollectionSyncMetadata({
      collectionId,
      name: renameTo,
      apiFileUpdateTime,
      tx
    });
    return renameTo !== undefined
      ? DatasetCollectionSyncResultEnum.success
      : DatasetCollectionSyncResultEnum.sameRaw;
  };

  // 同正文收敛：统一处理未提交过期替换的撤销、在途同正文转正放行、临时原文回收、改名与返回值映射。
  const applyMatchedLandedContent = async (
    latest: DatasetCollectionDTO,
    tx?: DbSession
  ): Promise<{ result: DatasetCollectionSyncResultEnum; needsWakeup: boolean }> => {
    let needsWakeup = false;
    const existingParse = latest.training?.parse;
    if (existingParse) {
      // 已提交 active 批次且库中 hashRawText 已匹配当前正文：正在清旧/转正的正是这份正文，无需返回 409 或撤销，按 sameRaw 处理改名即可。
      if (existingParse.parseRunId && existingParse.status === 'active') {
        return {
          result: await updateTitleIfChanged({
            latest,
            tx,
            apiFileUpdateTime: confirmedApiFileUpdateTime(latest)
          }),
          needsWakeup: false
        };
      }
      if (!tx) {
        throw new Error('Transaction is required to cancel uncommitted parse');
      }
      if (existingParse.parseRunId) {
        throw new ApiHttpError(409, 'Collection is currently syncing, please retry later');
      }
      const cancelled = await collectionRepo.cancelTrainingTask({
        teamId,
        datasetId,
        collectionId,
        cancelParse: true,
        tx
      });
      if (!cancelled) {
        throw new ApiHttpError(409, 'Collection is currently syncing, please retry later');
      }
      await scheduleParseRawTextDeletion({
        key: existingParse.rawTextS3Key,
        fileId: latest.fileId,
        datasetId,
        tx
      });
      const settled = await settleDatasetTrainingRoundAfterWrite(
        { teamId, datasetId, collectionId },
        tx
      );
      needsWakeup = !settled;
    }

    return {
      result: await updateTitleIfChanged({
        latest,
        tx,
        apiFileUpdateTime: confirmedApiFileUpdateTime(latest)
      }),
      needsWakeup
    };
  };

  // 判断是否为“首次异步导入已被 Worker 领取且尚未提交”，此类在途任务不接受周期同步抢断重置，避免白耗 PDF/AI 分段 token。
  const isClaimedInitialParseInProgress = (doc: DatasetCollectionDTO) =>
    !doc.hashRawText &&
    !doc.parseIncomplete &&
    doc.training?.parse?.status === 'active' &&
    !doc.training.parse.parseRunId &&
    Boolean(doc.training.runId);

  // 判重仅认正式表已完整落地的 hashRawText，或当前正在清旧/转正的同正文 active 批次（pendingHashRawText）；
  // 若已提交 active 批次正在落地其他正文，绝不能命中旧 hashRawText 判 sameRaw，须交由下游返 409。
  const hasMatchedContent = (doc: DatasetCollectionDTO) => {
    const parse = doc.training?.parse;
    if (parse?.parseRunId) {
      return parse.status === 'active' && parse.pendingHashRawText === hashRawText;
    }
    return Boolean(doc.hashRawText && !doc.parseIncomplete && doc.hashRawText === hashRawText);
  };

  // 预取正文期间也可能启动手动重训。事务内再读时同样不能按正文哈希撤销新的分块策略。
  // 0) 首次异步导入已被 Worker 领取（有 training.runId 且未提交）：直接按 sameRaw 收敛（仅处理改名），不上传新原文也不撤销执行权。
  if (isClaimedInitialParseInProgress(currentSnapshot)) {
    return updateTitleIfChanged({ latest: currentSnapshot });
  }

  // 1) 最新正文与已完整落地正文（或在途同正文 active 批次）一致：无需重新解析或清旧；若存在未提交过期替换（如 A -> B -> A），原子撤销并回收临时原文。
  if (hasMatchedContent(currentSnapshot)) {
    const matchedOutcome = await runInTransaction(
      async (tx) => {
        const latest = await readSyncTarget(tx);
        if (!hasMatchedContent(latest)) return null;
        return applyMatchedLandedContent(latest, tx);
      },
      withMongoCommitTimeout([
        DatasetCollectionRepoToken,
        DatasetDataRepoToken,
        DatasetQaTrainingRepoToken,
        S3TtlRepoToken
      ])
    );
    if (matchedOutcome) {
      if (matchedOutcome.needsWakeup) {
        await enqueueDatasetTrainingBatch({ teamId, collectionIds: [collectionId] });
      }
      return matchedOutcome.result;
    }
  }

  // 2) 首次异步导入刷新/重试（库中尚无已落地 hashRawText，不设 clearBeforePromote 以保留已确认的手工追加），
  //    或已有落地正文发生变更（设 clearBeforePromote: true 走先暂存、再 500 条分批清旧、后转正）。
  const modelHandle = await getTeamModelHandle({ teamId });
  const agentModelData = modelHandle.getModelData(getDatasetModelReference(dataset, 'agent'), {
    type: 'llm'
  });
  const embeddingModelData = modelHandle.getModelData(
    getDatasetModelReference(dataset, 'embedding'),
    { type: 'embedding' }
  );
  const vlmModelData = modelHandle.getModelData(getDatasetModelReference(dataset, 'vlm'), {
    type: 'llm',
    vision: true,
    optional: true
  });

  const rawTextS3Key = await getS3DatasetSource().upload({
    datasetId,
    buffer: Buffer.from(rawText, 'utf-8'),
    filename: 'parse-source.txt',
    contentType: 'text/plain; charset=UTF-8'
  });

  let syncOutcome: { result: DatasetCollectionSyncResultEnum; needsWakeup: boolean };
  try {
    syncOutcome = await runInTransaction(
      async (tx) => {
        const latest = await readSyncTarget(tx);
        // 上传临时正文期间若首次解析已被 Worker 领取，回收本次临时文件并直接按 sameRaw 处理改名，不抢断执行权。
        if (isClaimedInitialParseInProgress(latest)) {
          await scheduleParseRawTextDeletion({ key: rawTextS3Key, datasetId, tx });
          return { result: await updateTitleIfChanged({ latest, tx }), needsWakeup: false };
        }
        // 上传临时正文期间若 Worker 恰好落地或提交了相同正文，回收本次临时文件并走统一同正文分支。
        if (hasMatchedContent(latest)) {
          await scheduleParseRawTextDeletion({ key: rawTextS3Key, datasetId, tx });
          return applyMatchedLandedContent(latest, tx);
        }

        // 仅当存在待替换的已完整落地版本（hashRawText）或正式表已被部分清旧/转正（parseIncomplete）时清旧；
        // 首次导入尚未转正即失败（!hashRawText && !parseIncomplete）时直接重同步必须保留用户已确认的手工追加分块。
        const shouldClearBeforePromote = Boolean(latest.hashRawText || latest.parseIncomplete);
        // 正文变化待重解析：旧标记对应的是旧正文，必须成对移除。
        // 不能在这里提前写新时间：重解析完成前旧 hashRawText 仍在，会让下一轮预筛把未落地的正文误跳过。
        if (
          collection.type === DatasetCollectionTypeEnum.apiFile &&
          latest.metadata &&
          (API_FILE_UPDATE_TIME_METADATA_KEY in latest.metadata ||
            API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY in latest.metadata)
        ) {
          await updateApiFileCollectionSyncMetadata({
            collectionId,
            clearApiFileUpdateTime: true,
            tx
          });
        }
        await ensureDatasetCollectionTraining(
          {
            teamId,
            tmbId: String(collection.tmbId),
            datasetId,
            collectionId,
            vectorModelId: embeddingModelData.modelId!,
            agentModelId: agentModelData.modelId,
            vlmModelId: vlmModelData?.modelId,
            parse: true,
            parsePayload: {
              rawTextS3Key,
              ...(shouldClearBeforePromote ? { clearBeforePromote: true } : {}),
              ...(title && title !== latest.name ? { pendingName: title } : {})
            },
            forceResume: true
          },
          tx
        );
        return { result: DatasetCollectionSyncResultEnum.success, needsWakeup: true };
      },
      withMongoCommitTimeout([
        DatasetRepoToken,
        DatasetCollectionRepoToken,
        DatasetDataRepoToken,
        DatasetQaTrainingRepoToken,
        UsageRepoToken,
        UsageItemRepoToken,
        S3TtlRepoToken
      ])
    );
  } catch (error) {
    if (!isDbTransactionOutcomeUnknownError(error)) {
      await scheduleS3Deletion({
        bucketName: 'private',
        key: rawTextS3Key,
        delayMs: 0
      }).catch((cleanupError) => {
        logger.warn('Failed to cleanup temp sync rawText S3 object after transaction failure', {
          collectionId,
          rawTextS3Key,
          error: cleanupError
        });
      });
    }
    throw error;
  }

  if (syncOutcome.needsWakeup) {
    await enqueueDatasetTrainingBatch({
      teamId,
      collectionIds: [collectionId]
    });
  }

  return syncOutcome.result;
};

/*
  QA: 独立进程
  Chunk: Image Index -> Auto index -> index
*/
export const getTrainingModeByCollection = ({
  trainingType,
  autoIndexes,
  imageIndex,
  supportImageIndex = false
}: {
  trainingType?: DatasetCollectionDataProcessModeEnum;
  autoIndexes?: boolean;
  imageIndex?: boolean;
  supportImageIndex?: boolean;
}) => {
  if (trainingType === DatasetCollectionDataProcessModeEnum.imageParse && isProVersion()) {
    return TrainingModeEnum.imageParse;
  }

  if (trainingType === DatasetCollectionDataProcessModeEnum.qa) {
    return TrainingModeEnum.qa;
  }
  if (
    trainingType === DatasetCollectionDataProcessModeEnum.chunk &&
    imageIndex &&
    supportImageIndex &&
    isProVersion()
  ) {
    return TrainingModeEnum.image;
  }
  // chunk（文件）与 template（FAQ q/a）共用 auto 准入；图片模式优先级在上方。
  if (
    (trainingType === DatasetCollectionDataProcessModeEnum.chunk ||
      trainingType === DatasetCollectionDataProcessModeEnum.template) &&
    autoIndexes &&
    isProVersion()
  ) {
    return TrainingModeEnum.auto;
  }
  return TrainingModeEnum.index;
};
