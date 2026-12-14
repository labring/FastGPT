import { isProVersion } from '../../../common/system/constants';
import {
  readChunkImagePrefixIdForRebuild,
  updateApiFileCollectionSyncMetadata
} from './entity';
import type { ClientSession } from '../../../common/mongo';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbTransactionConflictError, isDbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type {
  DatasetCollectionBasicMetaDTO,
  DatasetCollectionDeleteDetailDTO,
  DatasetCollectionDTO,
  DatasetCollectionIdDatasetDTO
} from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { DatasetCollectionTagV2RepoToken } from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo';
import { datasetCollectionTagService } from '../tag/service';
import {
  type CollectionTagLabelType,
  type CollectionTagValueType,
  type CollectionWithDatasetEntityType,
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
import { hashStr } from '@fastgpt/global/common/string/tools';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { bridgeClientSessionToDbSession, mongoSessionRun } from '../../../common/mongo/sessionRun';
import {
  createCollectionAndInsertData,
  delCollection,
  resolveCollectionSubtreeNodeView
} from './controller';
import { enqueueDatasetTrainingBatch } from '../training/runtime';
import { collectionCanSync } from '@fastgpt/global/core/dataset/collection/utils';
import { getCollectionCollaborators } from '../../../support/permission/collection/collaborator';
import { carryOverCollectionPermission } from '../../../support/permission/collection/controller';
import {
  buildApiFileSyncMetadata,
  buildApiFileUpdateTimeMetadata,
  canSkipApiFileContentSync,
  canSyncApiFileByUpdateTime
} from '../apiDataset/utils';
import { getApiDatasetRequest } from '../apiDataset/index';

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
 * 重新拉取正文并与本地 hash 比对；变化则重建 collection，否则只做改名/时间回填。
 * 自定义 API 文件库先用远端 updateTime 预筛，命中时完全不拉正文；
 * 未命中或时间不可信时才读正文（强制绕过缓存），由 MD5 决定是否重建。
 */
export const syncCollection = async (
  collection: CollectionWithDatasetEntityType,
  options: {
    /** 每日同步从远端列表带入的修改时间；缺省时手动路径可补查一次详情 */
    apiFileUpdateTime?: Date;
    /** 每日同步逐文件关闭详情请求；手动单集合同步默认允许 best-effort 补查 */
    useRemoteDetail?: boolean;
  } = {}
) => {
  const dataset = collection.dataset;

  if (!collectionCanSync(collection.type)) {
    return Promise.reject(DatasetErrEnum.notSupportSync);
  }

  // 预筛只适用于自定义 API 文件库；详情查询是尽力而为，失败退回正文 MD5
  const apiFileDetail = await (async (): Promise<
    { updateTime?: Date; name?: string } | undefined
  > => {
    if (
      collection.type !== DatasetCollectionTypeEnum.apiFile ||
      !canSyncApiFileByUpdateTime(dataset.apiDatasetServer)
    )
      return undefined;
    if (options.apiFileUpdateTime) return { updateTime: options.apiFileUpdateTime };
    if (options.useRemoteDetail === false || !collection.apiFileId) return undefined;
    try {
      const request = await getApiDatasetRequest(dataset.apiDatasetServer);
      const detail = await request.getFileDetail({ apiFileId: collection.apiFileId });
      return detail.success
        ? { updateTime: detail.data.updateTime, name: detail.data.name }
        : undefined;
    } catch {
      return undefined;
    }
  })();
  const apiFileUpdateTime = apiFileDetail?.updateTime;

  if (
    canSkipApiFileContentSync({
      collection,
      apiDatasetServer: dataset.apiDatasetServer,
      remoteUpdateTime: apiFileUpdateTime
    })
  ) {
    // 详情已拿到远端名称：命中跳过时也要完成改名，仍然不读正文
    const renameTo =
      apiFileDetail?.name && collection.name !== apiFileDetail.name
        ? apiFileDetail.name
        : undefined;
    if (renameTo !== undefined) {
      await updateApiFileCollectionSyncMetadata({
        collectionId: String(collection._id),
        teamId: String(collection.teamId),
        datasetId: String(collection.datasetId),
        name: renameTo
      });
      return DatasetCollectionSyncResultEnum.success;
    }
    return DatasetCollectionSyncResultEnum.sameRaw;
  }

  // 来源身份只能取自本次同步的 dataset 快照：同步途中改配置时，旧任务写出的标记仍属于旧来源，
  // 下一轮预筛会按来源不符自动失效，不能在这里重新读库取最新配置。
  const apiFileUpdateTimeMetadata = buildApiFileUpdateTimeMetadata(
    dataset.apiDatasetServer,
    apiFileUpdateTime
  );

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
    ...sourceReadType,
    // 同步必须拿最新正文：预览链接可能不变但内容已换，命中旧缓存会把新版本误判为未变化
    allowRawTextCache: false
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
          // 重建必须整体重建时间标记：本轮没有有效远端时间就删除两个旧键，
          // 否则新正文会沿用旧时间/旧来源，后续同时间的远端版本会被误跳过
          ...(collection.type === DatasetCollectionTypeEnum.apiFile
            ? { metadata: buildApiFileSyncMetadata(collection.metadata, apiFileUpdateTimeMetadata) }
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
  }

  // 只有正文已成功索引（有 hashRawText）才推进时间，否则下一轮仍会重新拉取正文
  const confirmedApiFileUpdateTime = collection.hashRawText
    ? apiFileUpdateTimeMetadata
    : undefined;
  const renameTo = title && collection.name !== title ? title : undefined;
  if (renameTo !== undefined || confirmedApiFileUpdateTime !== undefined) {
    await updateApiFileCollectionSyncMetadata({
      collectionId: String(collection._id),
      teamId: String(collection.teamId),
      datasetId: String(collection.datasetId),
      name: renameTo,
      apiFileUpdateTime: confirmedApiFileUpdateTime
    });
  }
  if (renameTo !== undefined) {
    return DatasetCollectionSyncResultEnum.success;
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
