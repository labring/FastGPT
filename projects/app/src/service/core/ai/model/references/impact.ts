import pLimit from 'p-limit';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import type { AppResourcesType } from '@fastgpt/global/core/app/type';
import {
  ReplaceableModelTypeSchema,
  type ModelImpactItem
} from '@fastgpt/global/openapi/core/ai/model/references';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import {
  findPublishedVersionModelResources,
  findTeamPublishedAppPointerPage,
  iteratePublishedVersionModelResources,
  iterateTeamPublishedVersionIds
} from '@fastgpt/service/core/app/resourceLookup';
import {
  datasetModelSlots,
  getDatasetStoredModelId,
  iterateDatasetModelReferences,
  type DatasetModelReferenceRow
} from '@fastgpt/service/core/dataset/entity';
import { createReferenceModelLookup, getStaticModelReference } from './reference';

const datasetModelFields = Object.values(datasetModelSlots);
type DatasetModelIdValue = DatasetModelReferenceRow[(typeof datasetModelFields)[number]];

export type PublishedModelReplacementCandidate = {
  appId: string;
  publishedVersionId: string;
};

export const getDatasetReferenceId = (value: DatasetModelIdValue) =>
  getStaticModelReference({ modelId: getDatasetStoredModelId(value) })?.modelId;

const versionBatchSize = 1000;
const appScanPageSize = 500;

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
      type: ReplaceableModelTypeSchema.safeParse(model?.type).data,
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
  for await (const dataset of iterateDatasetModelReferences({
    teamId,
    modelIds: requestedIdList
  })) {
    datasetCount += count(getDatasetReferenceIds(dataset), 'datasetCount');
  }

  let appCount = 0;
  const processVersionBatch = async (versionIds: string[]) => {
    if (versionIds.length === 0) return;
    const resources = await findPublishedVersionModelResources({
      versionIds: [...new Set(versionIds)],
      modelIds: requestedIdList
    });
    for (const versionId of versionIds) {
      appCount += count(getAppResourceModelIds(resources.get(versionId)), 'appCount');
    }
  };

  let pendingVersionIds: string[] = [];
  for await (const versionId of iterateTeamPublishedVersionIds(teamId)) {
    pendingVersionIds.push(versionId);
    if (pendingVersionIds.length >= versionBatchSize) {
      const batch = pendingVersionIds;
      pendingVersionIds = [];
      await processVersionBatch(batch);
    }
  }
  await processVersionBatch(pendingVersionIds);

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
  const requestedIdList = requestedIds && [...requestedIds];
  const matchesId = (id: string) =>
    requestedIds ? requestedIds.has(id) : !modelLookup.byId.get(id)?.isActive;

  // 先扫描知识库游标，命中任意一条即关闭游标返回，避免继续扫描应用版本。
  for await (const dataset of iterateDatasetModelReferences({
    teamId,
    modelIds: requestedIdList
  })) {
    if (getDatasetReferenceIds(dataset).some(matchesId)) return { exists: true };
  }

  let found = false;
  const scanVersionBatch = async (batch: string[]) => {
    if (found || batch.length === 0) return;
    for await (const resources of iteratePublishedVersionModelResources({
      versionIds: batch,
      modelIds: requestedIdList
    })) {
      if (found) return;
      if (getAppResourceModelIds(resources).some(matchesId)) {
        found = true;
        return;
      }
    }
  };

  // 流式分批读取发布指针：首批 200 条快速短路探测，未命中再以有界并发扫描后续批次。
  const probeSize = 200;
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
    for await (const versionId of iterateTeamPublishedVersionIds(teamId)) {
      if (found || scanFailure) break;
      pendingBatch.push(versionId);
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
    await Promise.all(inFlight);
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
  let lastAppId: string | undefined;
  for (;;) {
    const apps = await findTeamPublishedAppPointerPage({
      teamId,
      afterAppId: lastAppId,
      limit: appScanPageSize
    });
    if (apps.length === 0) break;

    lastAppId = apps[apps.length - 1].appId;
    const versionIds = [
      ...new Set(
        apps.flatMap(({ publishedVersionId }) => (publishedVersionId ? [publishedVersionId] : []))
      )
    ];
    const resources = await findPublishedVersionModelResources({ versionIds });
    const candidates = apps.flatMap(({ appId, publishedVersionId }) =>
      publishedVersionId &&
      getAppResourceModelIds(resources.get(publishedVersionId)).some(matchesId)
        ? [{ appId, publishedVersionId }]
        : []
    );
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
