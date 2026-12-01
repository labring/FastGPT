import pLimit from 'p-limit';
import { chunk } from 'lodash-es';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { AppResourcesType } from '@fastgpt/global/core/app/type';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { ModelImpactItem } from '@fastgpt/global/openapi/core/ai/model/references';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { buildAppResourceMongoQuery } from '@fastgpt/service/core/app/resource/utils';
import { findTeamPublishedVersionPointerKeys } from '@fastgpt/service/core/app/resourceLookup';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { MongoAppVersion } from '@fastgpt/service/core/app/version/schema';
import { getDatasetModelReference } from '@fastgpt/service/core/dataset/model';
import { MongoDataset } from '@fastgpt/service/core/dataset/schema';
import { createReferenceModelLookup, getStaticModelReference } from './reference';

export const publishedModelReferenceAppScope = (teamId: string) => ({
  teamId,
  deleteTime: null,
  publishedVersionId: { $exists: true, $ne: null }
});

export const datasetModelReferenceScope = (teamId: string) => ({
  teamId,
  deleteTime: null,
  type: { $ne: DatasetTypeEnum.folder }
});

export const datasetModelReferenceProjection = {
  _id: 1,
  agentModelId: 1,
  agentModel: 1,
  vlmModelId: 1,
  vlmModel: 1,
  vectorModelId: 1,
  vectorModel: 1
} as const;

export const findDatasetModelReferences = (teamId: string) =>
  MongoDataset.find(datasetModelReferenceScope(teamId), datasetModelReferenceProjection).lean();

export type DatasetModelReferenceRow = Awaited<
  ReturnType<typeof findDatasetModelReferences>
>[number];
export const datasetModelSlots = { agent: 'agent', vlm: 'vlm', vector: 'embedding' } as const;
const datasetFields: (keyof typeof datasetModelSlots)[] = ['agent', 'vlm', 'vector'];
// 查询覆盖历史大写实体 ID。计数时仍按 normalizeEntityId 精确匹配非实体 ID。
const modelIdCollation = { locale: 'en', strength: 2 };

/** 查询每个模型的影响数，仅读取当前发布指针与资源快照。 */
export const getTeamModelImpactSummary = async ({
  teamId,
  modelIds
}: {
  teamId: string;
  modelIds?: string[];
}) => {
  const [handle, apps] = await Promise.all([
    getTeamModelHandle({ teamId }),
    findTeamPublishedVersionPointerKeys(teamId)
  ]);
  const modelLookup = createReferenceModelLookup(handle.getAllModels());
  const requestedIds = modelIds && new Set(modelIds.map(normalizeEntityId));
  const [versionResources, datasets] = await Promise.all([
    loadPublishedVersionResources(getPublishedVersionIds(apps), requestedIds && [...requestedIds]),
    requestedIds
      ? MongoDataset.find(
          {
            ...datasetModelReferenceScope(teamId),
            ...buildDatasetImpactCandidateFilter(requestedIds, modelLookup)
          },
          datasetModelReferenceProjection
        )
          .collation(modelIdCollation)
          .lean()
      : findDatasetModelReferences(teamId)
  ]);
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

  const appCount = apps.reduce(
    (total, app) =>
      total +
      count(
        getAppResourceModelIds(versionResources.get(String(app.publishedVersionId))),
        'appCount'
      ),
    0
  );
  const datasetCount = datasets.reduce(
    (total, dataset) =>
      total + count(getDatasetReferenceIds(dataset, modelLookup).values(), 'datasetCount'),
    0
  );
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
  const datasetFilter = requestedIds
    ? {
        ...datasetModelReferenceScope(teamId),
        ...buildDatasetImpactCandidateFilter(requestedIds, modelLookup)
      }
    : datasetModelReferenceScope(teamId);
  const datasetQuery = MongoDataset.find(datasetFilter, datasetModelReferenceProjection);
  const datasetCursor = (requestedIds ? datasetQuery.collation(modelIdCollation) : datasetQuery)
    .lean()
    .cursor();
  try {
    for await (const dataset of datasetCursor) {
      for (const id of getDatasetReferenceIds(dataset, modelLookup).values()) {
        if (matchesId(id)) return { exists: true };
      }
    }
  } finally {
    await datasetCursor.close();
  }

  // 知识库未命中时先用小批次快速短路探测已发布版本，未命中再并发扫描剩余批次并共享早停标志。
  const apps = await findTeamPublishedVersionPointerKeys(teamId);
  const versionIds = getPublishedVersionIds(apps);
  if (versionIds.length === 0) return { exists: false };

  const resourceQuery = requestedIds
    ? buildAppResourceMongoQuery({ type: 'model', ids: [...requestedIds] })
    : { resources: { $elemMatch: { type: 'model' } } };

  let found = false;
  const scanVersionBatch = async (batch: string[]) => {
    if (found) return;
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

  const probeSize = 200;
  await scanVersionBatch(versionIds.slice(0, probeSize));
  if (found) return { exists: true };

  const rest = versionIds.slice(probeSize);
  if (rest.length > 0) {
    const limit = pLimit(4);
    await Promise.all(chunk(rest, 1000).map((batch) => limit(() => scanVersionBatch(batch))));
  }

  return { exists: found };
};

/** 替换前仅从资源快照挑出候选应用，工作流留到单条改写时读取。 */
export const findPublishedModelReplacementCandidates = async (
  teamId: string,
  matchesId: (modelId: string) => boolean
) => {
  const apps = await MongoApp.find(publishedModelReferenceAppScope(teamId), {
    _id: 1,
    publishedVersionId: 1
  }).lean();
  const resources = await loadPublishedVersionResources(getPublishedVersionIds(apps));
  return apps.flatMap((app) => {
    const publishedVersionId = String(app.publishedVersionId);
    return getAppResourceModelIds(resources.get(publishedVersionId)).some(matchesId)
      ? [{ appId: String(app._id), publishedVersionId }]
      : [];
  });
};

export const getAppResourceModelIds = (resources: AppResourcesType | undefined) =>
  Array.isArray(resources)
    ? resources.flatMap((resource) =>
        resource?.type === 'model' && typeof resource.id === 'string'
          ? [normalizeEntityId(resource.id)]
          : []
      )
    : [];

/** 在库内缩小候选集，引用解析仍按稳定 ID 优先和历史名称规则执行。 */
const buildDatasetImpactCandidateFilter = (
  requestedIds: ReadonlySet<string>,
  lookup: ReturnType<typeof createReferenceModelLookup>
) => {
  const ids = [...requestedIds];
  const names = new Set(ids);
  for (const id of ids) {
    const model = lookup.byId.get(id);
    if (model?.scope === ModelScopeEnum.system) names.add(model.model);
  }
  const legacyNames = [...names];
  const mayHaveBsonId = ids.some(isValidEntityId);
  return {
    $or: datasetFields.flatMap((field) => [
      { [`${field}ModelId`]: { $in: ids } },
      { [`${field}Model`]: { $in: legacyNames } },
      // String 字段的查询会转换 BSON ID，旧记录按实际 BSON 类型纳入候选。
      ...(mayHaveBsonId ? [{ [`${field}ModelId`]: { $type: 'objectId' } }] : [])
    ])
  };
};

const getDatasetReferenceIds = (
  dataset: DatasetModelReferenceRow,
  lookup: ReturnType<typeof createReferenceModelLookup>
) => {
  const ids = new Map<keyof typeof datasetModelSlots, string>();
  for (const field of datasetFields) {
    const reference = getStaticModelReference(
      getDatasetModelReference(dataset, datasetModelSlots[field])
    );
    if (!reference) continue;
    const id = lookup.find(reference)?.modelId ?? reference.modelId ?? reference.model;
    if (id) ids.set(field, id);
  }
  return ids;
};

const getPublishedVersionIds = (apps: { publishedVersionId?: string | null }[]) => [
  ...new Set(
    apps.flatMap(({ publishedVersionId }) =>
      publishedVersionId ? [String(publishedVersionId)] : []
    )
  )
];

const queryPublishedVersionBatches = async <T>(
  ids: string[],
  query: (batch: string[]) => PromiseLike<T[]>
) => {
  const limit = pLimit(4);
  const batches = await Promise.all(
    chunk(ids, 1000).map((batch) => limit(() => Promise.resolve(query(batch))))
  );
  return batches.flat();
};

const loadPublishedVersionResources = async (ids: string[], modelIds?: string[]) => {
  const resourceQuery = modelIds
    ? buildAppResourceMongoQuery({ type: 'model', ids: modelIds })
    : { resources: { $elemMatch: { type: 'model' } } };
  const versions = await queryPublishedVersionBatches(ids, (batch) => {
    const query = MongoAppVersion.find(
      { _id: { $in: batch }, ...resourceQuery },
      { _id: 1, resources: 1 }
    );
    return (modelIds ? query.collation(modelIdCollation) : query).lean();
  });
  return new Map(versions.map(({ _id, resources }) => [String(_id), resources]));
};
