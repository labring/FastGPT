import pLimit from 'p-limit';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { AppResourcesType } from '@fastgpt/global/core/app/type';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { ModelImpactItem } from '@fastgpt/global/openapi/core/ai/model/references';
import { Types } from '@fastgpt/service/common/mongo';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { buildAppResourceMongoQuery } from '@fastgpt/service/core/app/resource/utils';
import { findTeamPublishedVersionPointerKeys } from '@fastgpt/service/core/app/resourceLookup';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { MongoAppVersion } from '@fastgpt/service/core/app/version/schema';
import { MongoDataset } from '@fastgpt/service/core/dataset/schema';
import { createReferenceModelLookup, getStaticModelReference } from './reference';

export const publishedModelReferenceAppScope = (teamId: string) => ({
  teamId,
  deleteTime: null,
  publishedVersionId: { $exists: true, $ne: null }
});

export const datasetModelReferenceScope = (teamId: string) => ({
  teamId: new Types.ObjectId(teamId),
  deleteTime: null,
  type: { $ne: DatasetTypeEnum.folder }
});

export const datasetModelReferenceProjection = {
  _id: 1,
  agentModelId: 1,
  vlmModelId: 1,
  vectorModelId: 1
} as const;

export const datasetModelReplacementProjection = {
  ...datasetModelReferenceProjection,
  name: 1,
  avatar: 1,
  type: 1
} as const;

export const datasetModelSlots = {
  agent: 'agentModelId',
  vlm: 'vlmModelId',
  embedding: 'vectorModelId'
} as const;
const datasetModelFields = Object.values(datasetModelSlots);
type DatasetModelIdValue = string | Types.ObjectId | null | undefined;
export type DatasetModelReferenceRow = Partial<
  Record<(typeof datasetModelFields)[number], DatasetModelIdValue>
> & {
  _id: Types.ObjectId;
  name?: string;
  avatar?: string;
  type?: DatasetTypeEnum;
};

export type PublishedModelReplacementCandidate = {
  appId: string;
  publishedVersionId: string;
};

export const getDatasetReferenceId = (value: DatasetModelIdValue) => {
  if (typeof value !== 'string' && !(value instanceof Types.ObjectId)) return;
  return getStaticModelReference({ modelId: value.toString() })?.modelId;
};

// 对历史大写实体 ID 做候选查询，计数仍按 normalizeEntityId 精确匹配。
const modelIdCollation = { locale: 'en', strength: 2 };
const versionBatchSize = 1000;
const appScanPageSize = 500;

/** CAS 需要比较历史 BSON 值，直接读取投影以跳过 Mongoose 的 ObjectId 转换。 */
export const findDatasetModelReferences = ({
  teamId,
  requestedIds,
  projection = datasetModelReferenceProjection
}: {
  teamId: string;
  requestedIds?: ReadonlySet<string>;
  projection?: Record<string, 1>;
}) => {
  const candidates = requestedIds ? [...requestedIds] : [];
  const ids = [
    ...candidates,
    ...candidates.filter(isValidEntityId).map((id) => new Types.ObjectId(id))
  ];
  return MongoDataset.collection.find<DatasetModelReferenceRow>(
    {
      ...datasetModelReferenceScope(teamId),
      ...(requestedIds && { $or: datasetModelFields.map((field) => ({ [field]: { $in: ids } })) })
    },
    {
      projection,
      ...(requestedIds && { collation: modelIdCollation })
    }
  );
};

/** 按游标流式统计每个模型的影响数，仅读取当前发布指针与资源快照。 */
export const getTeamModelImpactSummary = async ({
  teamId,
  modelIds
}: {
  teamId: string;
  modelIds?: string[];
}) => {
  const handle = await getTeamModelHandle({ teamId });
  const modelLookup = createReferenceModelLookup(handle.getAllModels());
  const requestedIds = modelIds && new Set(modelIds.map(normalizeEntityId));
  const requestedIdList = requestedIds && [...requestedIds];
  const items = new Map<string, ModelImpactItem>();
  const getItem = (modelId: string): ModelImpactItem => {
    const cached = items.get(modelId);
    if (cached) return cached;
    const model = modelLookup.byId.get(modelId);
    const item: ModelImpactItem = {
      modelId,
      status: !model?.isActive
        ? 'invalid'
        : model.isUpcomingDeprecation
          ? 'upcoming_deprecation'
          : 'active',
      source: model?.scope,
      type: model?.type === ModelTypeEnum.stt ? undefined : model?.type,
      name: model?.name,
      appCount: 0,
      datasetCount: 0
    };
    items.set(modelId, item);
    return item;
  };
  const count = (ids: Iterable<string>, field: 'appCount' | 'datasetCount') => {
    let matched = false;
    for (const id of new Set(ids)) {
      if (requestedIds ? !requestedIds.has(id) : modelLookup.byId.get(id)?.isActive) continue;
      getItem(id)[field]++;
      matched = true;
    }
    return Number(matched);
  };

  let datasetCount = 0;
  const datasetCursor = findDatasetModelReferences({ teamId, requestedIds });
  try {
    for await (const dataset of datasetCursor) {
      datasetCount += count(getDatasetReferenceIds(dataset), 'datasetCount');
    }
  } finally {
    await datasetCursor.close();
  }

  let appCount = 0;
  const appPointerCursor = findTeamPublishedVersionPointerKeys(teamId).cursor();
  const processVersionBatch = async (versionIds: string[]) => {
    if (versionIds.length === 0) return;
    const resources = await loadPublishedVersionResources({
      ids: [...new Set(versionIds)],
      modelIds: requestedIdList
    });
    for (const versionId of versionIds) {
      appCount += count(getAppResourceModelIds(resources.get(versionId)), 'appCount');
    }
  };

  let pendingVersionIds: string[] = [];
  try {
    for await (const app of appPointerCursor) {
      if (!app.publishedVersionId) continue;
      pendingVersionIds.push(String(app.publishedVersionId));
      if (pendingVersionIds.length >= versionBatchSize) {
        const batch = pendingVersionIds;
        pendingVersionIds = [];
        await processVersionBatch(batch);
      }
    }
    await processVersionBatch(pendingVersionIds);
  } finally {
    await appPointerCursor.close();
  }

  return {
    items: requestedIds
      ? [...requestedIds].map((id) => items.get(id)).filter((item) => item !== undefined)
      : [...items.values()],
    appCount,
    datasetCount
  };
};

/** 仅判断是否存在任意受影响的知识库或已发布应用，在数据库游标命中首条记录后立即关闭并返回。 */
export const hasTeamModelImpact = async ({
  teamId,
  modelIds
}: {
  teamId: string;
  modelIds?: string[];
}): Promise<{ exists: boolean }> => {
  const handle = await getTeamModelHandle({ teamId });
  const modelLookup = createReferenceModelLookup(handle.getAllModels());
  const requestedIds = modelIds && new Set(modelIds.map(normalizeEntityId));
  const matchesId = (id: string) =>
    requestedIds ? requestedIds.has(id) : !modelLookup.byId.get(id)?.isActive;

  // 先扫描知识库游标，命中任意一条即关闭游标返回，避免继续扫描应用版本。
  const datasetCursor = findDatasetModelReferences({ teamId, requestedIds });
  try {
    for await (const dataset of datasetCursor) {
      if (getDatasetReferenceIds(dataset).some(matchesId)) return { exists: true };
    }
  } finally {
    await datasetCursor.close();
  }

  const resourceQuery = requestedIds
    ? buildAppResourceMongoQuery({ type: 'model', ids: [...requestedIds] })
    : { resources: { $elemMatch: { type: 'model' } } };

  let found = false;
  const scanVersionBatch = async (batch: string[]) => {
    if (found || batch.length === 0) return;
    const versionQuery = MongoAppVersion.find(
      { _id: { $in: batch }, ...resourceQuery },
      { _id: 1, resources: 1 }
    );
    const versionCursor = (requestedIds ? versionQuery.collation(modelIdCollation) : versionQuery)
      .lean()
      .cursor();
    try {
      for await (const version of versionCursor) {
        if (found) return;
        if (getAppResourceModelIds(version.resources).some(matchesId)) {
          found = true;
          return;
        }
      }
    } finally {
      await versionCursor.close();
    }
  };

  // 流式分批读取发布指针：首批 200 条快速短路探测，未命中再以有界并发扫描后续批次。
  const probeSize = 200;
  const appPointerCursor = findTeamPublishedVersionPointerKeys(teamId).cursor();
  const limit = pLimit(4);
  const inFlight = new Set<Promise<void>>();
  let scanFailure: { error: unknown } | undefined;
  let probed = false;
  let pendingBatch: string[] = [];

  const enqueueBatch = async (batch: string[]) => {
    const task = limit(() => scanVersionBatch(batch))
      .catch((error: unknown) => {
        // 读取发布指针时后台批次也可能失败，不能把已完成的失败任务当作未命中。
        scanFailure ??= { error };
      })
      .finally(() => {
        inFlight.delete(task);
      });
    inFlight.add(task);
    // 限制排队批次数，保证内存占用不随团队规模线性增长。
    if (inFlight.size >= 4) {
      await Promise.race(inFlight);
    }
  };

  try {
    for await (const app of appPointerCursor) {
      if (found || scanFailure) break;
      if (!app.publishedVersionId) continue;
      pendingBatch.push(String(app.publishedVersionId));
      const threshold = probed ? versionBatchSize : probeSize;
      if (pendingBatch.length < threshold) continue;

      const batch = [...new Set(pendingBatch)];
      pendingBatch = [];
      if (!probed) {
        probed = true;
        await scanVersionBatch(batch);
        if (found) break;
      } else {
        await enqueueBatch(batch);
      }
    }
    if (!found && !scanFailure && pendingBatch.length > 0) {
      await enqueueBatch([...new Set(pendingBatch)]);
    }
  } finally {
    await Promise.all([appPointerCursor.close(), ...inFlight]);
  }

  if (!found && scanFailure) throw scanFailure.error;
  return { exists: found };
};

/** 按稳定 _id 游标分页读取候选发布应用，每页只加载当页版本的资源快照，避免整团队入内存。 */
export const forEachPublishedModelReplacementCandidatePage = async ({
  teamId,
  matchesId,
  onPage
}: {
  teamId: string;
  matchesId: (modelId: string) => boolean;
  onPage: (candidates: PublishedModelReplacementCandidate[]) => Promise<void>;
}) => {
  let lastAppId: Types.ObjectId | undefined;
  for (;;) {
    const apps = await MongoApp.find(
      {
        ...publishedModelReferenceAppScope(teamId),
        ...(lastAppId && { _id: { $gt: lastAppId } })
      },
      { _id: 1, publishedVersionId: 1 }
    )
      .sort({ _id: 1 })
      .limit(appScanPageSize)
      .lean();
    if (apps.length === 0) break;

    lastAppId = new Types.ObjectId(String(apps[apps.length - 1]._id));
    const versionIds = [
      ...new Set(
        apps.flatMap(({ publishedVersionId }) =>
          publishedVersionId ? [String(publishedVersionId)] : []
        )
      )
    ];
    const resources =
      versionIds.length > 0 ? await loadPublishedVersionResources({ ids: versionIds }) : new Map();
    const candidates = apps.flatMap((app) => {
      const publishedVersionId = String(app.publishedVersionId);
      return getAppResourceModelIds(resources.get(publishedVersionId)).some(matchesId)
        ? [{ appId: String(app._id), publishedVersionId }]
        : [];
    });
    if (candidates.length > 0) {
      await onPage(candidates);
    }
    if (apps.length < appScanPageSize) break;
  }
};

export const getAppResourceModelIds = (resources: AppResourcesType | undefined) =>
  Array.isArray(resources)
    ? resources.flatMap((resource) =>
        resource?.type === 'model' && typeof resource.id === 'string'
          ? [normalizeEntityId(resource.id)]
          : []
      )
    : [];

const getDatasetReferenceIds = (dataset: DatasetModelReferenceRow) =>
  datasetModelFields
    .map((field) => getDatasetReferenceId(dataset[field]))
    .filter((id) => id !== undefined);

const loadPublishedVersionResources = async ({
  ids,
  modelIds
}: {
  ids: string[];
  modelIds?: string[];
}) => {
  if (ids.length === 0) return new Map<string, AppResourcesType | undefined>();
  const resourceQuery = modelIds
    ? buildAppResourceMongoQuery({ type: 'model', ids: modelIds })
    : { resources: { $elemMatch: { type: 'model' } } };
  const query = MongoAppVersion.find(
    { _id: { $in: ids }, ...resourceQuery },
    { _id: 1, resources: 1 }
  );
  const versions = await (modelIds ? query.collation(modelIdCollation) : query).lean();
  return new Map(versions.map(({ _id, resources }) => [String(_id), resources]));
};
