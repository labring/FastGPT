import { isProVersion } from '../../../common/system/constants';
import { MongoDatasetCollection } from './schema';
import { readChunkImagePrefixIdForRebuild, updateApiFileCollectionSyncMetadata } from './entity';
import type { ClientSession } from '../../../common/mongo';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbTransactionConflictError, isDbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { DatasetCollectionTagV2RepoToken } from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo';
import { datasetCollectionTagService } from '../tag/service';
import {
  type CollectionTagLabelType,
  type CollectionTagValueType,
  type CollectionWithDatasetType,
  type DatasetCollectionTagType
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
import { readDatasetSourceRawText } from '../read';
import { getApiDatasetRequest } from '../apiDataset';
import {
  API_FILE_UPDATE_TIME_METADATA_KEY,
  canSkipApiFileContentSync,
  canSyncApiFileByUpdateTime,
  resolveApiFileUpdateTimeMetadata
} from '../apiDataset/utils';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { bridgeClientSessionToDbSession, mongoSessionRun } from '../../../common/mongo/sessionRun';
import { createCollectionAndInsertData, delCollection } from './controller';
import { enqueueDatasetTrainingBatch } from '../training/runtime';
import { collectionCanSync } from '@fastgpt/global/core/dataset/collection/utils';
import { getCollectionCollaborators } from '../../../support/permission/collection/collaborator';
import { carryOverCollectionPermission } from '../../../support/permission/collection/controller';

/**
 * get all collection by top collectionId
 */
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
}) {
  async function find(id: string) {
    // find children
    const children = await MongoDatasetCollection.find(
      { teamId, datasetId, parentId: id },
      fields
    ).lean();

    let collections = children;

    for (const child of children) {
      const grandChildrenIds = await find(child._id);
      collections = collections.concat(grandChildrenIds);
    }

    return collections;
  }
  const [collection, childCollections] = await Promise.all([
    MongoDatasetCollection.findById(collectionId, fields).lean(),
    find(collectionId)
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
  tagType?: DatasetCollectionTagType;
  value: string | number | string[];
}): DatasetErrEnum | undefined => {
  return validateAndNormalizeTagValue({ tagType, value }).error;
};

/**
 * 校验并规范化单个标签值，返回可直接持久化的 value。
 * - number/datetime：统一按 number 存储（字符串转 number、datetime 按 UTC 毫秒时间戳校验）
 * - string/array：仅校验，值原样返回
 * Collection 创建路径与 fastgpt-pro 标签值写路径共用，保证两条写链路存储格式一致
 */
export const validateAndNormalizeTagValue = ({
  tagType,
  value
}: {
  tagType?: DatasetCollectionTagType;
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
  session
}: {
  datasetId: string;
  teamId: string;
  session?: ClientSession;
}) {
  const datasetCollectionTagV2Repo = injectRepo(DatasetCollectionTagV2RepoToken);
  const tx = bridgeClientSessionToDbSession(session);
  const findDefaultTag = () =>
    datasetCollectionTagV2Repo.findMigrationCarrier({
      teamId,
      datasetId,
      tx
    });

  const existing = await findDefaultTag();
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
    // MongoDB 事务内发生 E11000 后事务已被中止，禁止再复用原 tx；若并发创建了承载记录则上抛可重试冲突。
    const inActiveTransaction =
      session !== undefined && session !== null && typeof session.inTransaction === 'function'
        ? session.inTransaction()
        : tx !== undefined;
    if (inActiveTransaction) {
      const racedCarrier = await datasetCollectionTagV2Repo.findMigrationCarrier({
        teamId,
        datasetId
      });
      if (racedCarrier) {
        throw new DbTransactionConflictError(error);
      }
      throw error;
    }
    const raced = await findDefaultTag();
    if (raced) return raced;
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
  session
}: {
  tags?: CollectionTagLabelType[];
  datasetId: string;
  teamId: string;
  session?: ClientSession;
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

  const tx = bridgeClientSessionToDbSession(session);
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
    const defaultTag = await ensureDatasetTagMigrationCarrier({ datasetId, teamId, session });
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
  tags
}: {
  datasetId: string;
  tags?: (string | CollectionTagValueType)[];
}): Promise<CollectionTagLabelType[] | undefined> => {
  if (!tags) return undefined;
  if (tags.length === 0) return [];

  const tagIds = tags.map((tag) => (typeof tag === 'string' ? tag : tag.tagId));
  const datasetCollectionTagV2Repo = injectRepo(DatasetCollectionTagV2RepoToken);
  const collectionTags = await datasetCollectionTagV2Repo.findNamesByDatasetAndIds({
    datasetId,
    ids: tagIds,
    useReadReplica: true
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
 * 手动同步没有远端列表数据时，best-effort 查一次详情取 updateTime。
 * 仅自定义 API 且调用方要求（默认是）时启用；定时同步已从列表取得时间，传 false 避免逐文件多发请求。
 * 详情失败/不可信返回 undefined，退回正文 + MD5 校验。
 */
const resolveApiFileRemoteUpdateTime = async (
  collection: CollectionWithDatasetType,
  { useRemoteDetail }: { useRemoteDetail: boolean }
) => {
  const dataset = collection.dataset;
  if (
    !useRemoteDetail ||
    !canSyncApiFileByUpdateTime(dataset.apiDatasetServer) ||
    !collection.apiFileId
  ) {
    return undefined;
  }
  try {
    const detail = await (
      await getApiDatasetRequest(dataset.apiDatasetServer)
    ).getFileDetail({
      apiFileId: collection.apiFileId
    });
    return detail.success ? detail.data.updateTime : undefined;
  } catch {
    return undefined;
  }
};

/**
 * 同步单个集合：拉取远端正文并比 hash，变化则以新 _id 重建。
 * options.apiFileUpdateTime 为每日同步已从远端树取得的修改时间；缺省时自定义 API 会 best-effort
 * 查详情（options.useRemoteDetail=false 时跳过，定时同步缺时间直接走 MD5）。
 * 远端时间未变且正文已成功索引时直接跳过正文拉取（下载/解密/解析）。
 * 同步拉正文不走旧缓存：预览链接不变但内容可能已换，缓存命中会把旧版本当成 sameRaw。
 */
export const syncCollection = async (
  collection: CollectionWithDatasetType,
  options: { apiFileUpdateTime?: Date; useRemoteDetail?: boolean } = {}
) => {
  const dataset = collection.dataset;

  if (!collectionCanSync(collection.type)) {
    return Promise.reject(DatasetErrEnum.notSupportSync);
  }

  const remoteUpdateTime =
    options.apiFileUpdateTime ??
    (await resolveApiFileRemoteUpdateTime(collection, {
      useRemoteDetail: options.useRemoteDetail ?? true
    }));
  if (
    canSkipApiFileContentSync({
      collection,
      apiDatasetServer: dataset.apiDatasetServer,
      remoteUpdateTime
    })
  ) {
    return DatasetCollectionSyncResultEnum.sameRaw;
  }

  // 已确认时间只在正文校验成功后随写入落库；本地尚无 hash 时正文并未入库，绝不推进时间，
  // 否则解析完成前远端已换版的场景会被永久跳过。
  const nextApiFileUpdateTime = resolveApiFileUpdateTimeMetadata(
    dataset.apiDatasetServer,
    remoteUpdateTime
  );
  const shouldPersistApiFileUpdateTime =
    Boolean(collection.hashRawText) &&
    nextApiFileUpdateTime !== undefined &&
    collection.metadata?.[API_FILE_UPDATE_TIME_METADATA_KEY] !== nextApiFileUpdateTime;
  const apiFileUpdateTimeMs = shouldPersistApiFileUpdateTime ? nextApiFileUpdateTime : undefined;

  // Get new text
  const sourceReadType = await (async () => {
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

  const { title, rawText } = await readDatasetSourceRawText({
    teamId: collection.teamId,
    tmbId: collection.tmbId,
    datasetId: collection.datasetId,
    // 同步必须拿到远端最新正文：预览链接可能不变而内容已换，旧缓存会把新版本误判为 sameRaw
    allowRawTextCache: false,
    ...sourceReadType
  });

  if (!rawText) {
    return DatasetCollectionSyncResultEnum.failed;
  }

  // Check if the original text is the same: skip if same
  const hashRawText = hashStr(rawText);
  if (collection.hashRawText && hashRawText !== collection.hashRawText) {
    const result = await mongoSessionRun(async (session) => {
      const chunkImagePrefixId = await readChunkImagePrefixIdForRebuild({
        teamId: String(collection.teamId),
        datasetId: String(collection.datasetId),
        collectionId: String(collection._id),
        tx: bridgeClientSessionToDbSession(session)
      });
      // 同步同样以新 _id 重建 collection：删除前留存权限快照，创建后写回，避免协作者配置丢失。
      const collaborators = await getCollectionCollaborators({
        teamId: collection.teamId,
        collectionId: String(collection._id),
        session
      });

      // Delete old collection
      await delCollection({
        collections: [collection],
        delImg: false,
        delFile: false,
        session
      });

      // Create new collection
      const created = await createCollectionAndInsertData({
        session,
        dataset,
        rawText: rawText,
        createCollectionParams: {
          ...collection,
          chunkImagePrefixId,
          name: title || collection.name,
          updateTime: new Date(),
          // 重建时沿用旧 metadata 并回填远端时间，避免下一轮重复拉正文
          ...(shouldPersistApiFileUpdateTime
            ? {
                metadata: {
                  ...collection.metadata,
                  [API_FILE_UPDATE_TIME_METADATA_KEY]: nextApiFileUpdateTime
                }
              }
            : {}),
          tags: await collectionTagsToTagLabel({
            datasetId: collection.datasetId,
            tags: collection.tags
          })
        }
      });

      await carryOverCollectionPermission({
        teamId: collection.teamId,
        collectionId: created.collectionId,
        collaborators,
        session
      });
      return created;
    });

    if (result.results.insertLen > 0) {
      await enqueueDatasetTrainingBatch({
        teamId: collection.teamId,
        collectionIds: [result.collectionId]
      });
    }

    return DatasetCollectionSyncResultEnum.success;
  } else if (title && collection.name !== title) {
    // 标题来自已确认的正文；名称与时间一次写入，否则 Pro 每轮在远端/本地名称间翻转，时间永远不回填
    await updateApiFileCollectionSyncMetadata({
      collectionId: String(collection._id),
      teamId: String(collection.teamId),
      datasetId: String(collection.datasetId),
      name: title,
      updateTimeMs: apiFileUpdateTimeMs
    });
    return DatasetCollectionSyncResultEnum.success;
  }
  if (shouldPersistApiFileUpdateTime && apiFileUpdateTimeMs !== undefined) {
    await updateApiFileCollectionSyncMetadata({
      collectionId: String(collection._id),
      teamId: String(collection.teamId),
      datasetId: String(collection.datasetId),
      updateTimeMs: apiFileUpdateTimeMs
    });
  }
  return DatasetCollectionSyncResultEnum.sameRaw;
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
