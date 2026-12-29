import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type {
  ModelImpactItem,
  ModelImpactResourcesQuery,
  ModelImpactResourcesResponse
} from '@fastgpt/global/openapi/core/ai/model/references';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { teamUsesAnyModel } from '@fastgpt/service/core/ai/model/references/orchestration';
import { getAppResourceModelIds } from '@fastgpt/service/core/app/resource/utils';
import {
  findPublishedAppListInfo,
  findPublishedVersionModelResources,
  findTeamPublishedAppPointerPage,
  iterateTeamPublishedVersionIds
} from '@fastgpt/service/core/app/resourceLookup';
import {
  findDatasetModelReferenceBasicInfoByIds,
  getDatasetReferenceId,
  getDatasetReferenceIds,
  iterateDatasetModelReferences
} from '@fastgpt/service/core/dataset/entity';
import { readTeamModelReplacementSources } from './sources';

export type PublishedModelReplacementCandidate = {
  appId: string;
  publishedVersionId: string;
};

const versionBatchSize = 1000;
const appScanPageSize = 500;

type ImpactQuery = { teamId: string; modelIds: string[] };

const prepareModelImpact = async ({ teamId, modelIds }: ImpactQuery) => {
  const handle = await getTeamModelHandle({ teamId });
  const ids = [...new Set(modelIds.map(normalizeEntityId))];
  const sources = await readTeamModelReplacementSources({ teamId, handle, modelIds: ids });
  const sourceById = new Map(sources.map((source) => [source.modelId, source]));
  const requestedIds = ids.filter((id) => sourceById.has(id));
  const matchesId = (id: string) => sourceById.has(id);
  const matchesAppId = (id: string) => {
    const source = sourceById.get(id);
    return source !== undefined && source.type !== ModelTypeEnum.embedding;
  };

  return { sources, requestedIds, matchesId, matchesAppId };
};

/** 按当前发布版本的资源快照及知识库模型槽位流式统计受影响资源。 */
export const getTeamModelImpactSummary = async ({ teamId, modelIds }: ImpactQuery) => {
  const { sources, requestedIds, matchesId, matchesAppId } = await prepareModelImpact({
    teamId,
    modelIds
  });
  if (requestedIds.length === 0) {
    return { items: [], appCount: 0, datasetCount: 0, embeddingDatasetCount: 0 };
  }
  const items = new Map<string, ModelImpactItem>(
    sources.map(
      ({ modelId, isActive, isUpcomingDeprecation, plannedDeprecationAt, scope, type, name }) => [
        modelId,
        {
          modelId,
          status: !isActive
            ? 'disabled'
            : isUpcomingDeprecation
              ? 'upcoming_deprecation'
              : 'active',
          plannedDeprecationAt,
          source: scope,
          type,
          name,
          appCount: 0,
          datasetCount: 0
        }
      ]
    )
  );
  const count = (ids: Iterable<string>, field: 'appCount' | 'datasetCount') => {
    const matchingIds = new Set(ids);
    for (const id of matchingIds) {
      const item = items.get(id);
      if (item) item[field]++;
    }
    return Number(matchingIds.size > 0);
  };

  let datasetCount = 0;
  let embeddingDatasetCount = 0;
  let vlmDatasetCount = 0;
  let audioDatasetCount = 0;
  let videoDatasetCount = 0;
  for await (const dataset of iterateDatasetModelReferences({
    teamId,
    modelIds: requestedIds
  })) {
    datasetCount += count(getDatasetReferenceIds(dataset).filter(matchesId), 'datasetCount');
    const embeddingId = getDatasetReferenceId(dataset.vectorModelId);
    if (embeddingId && matchesId(embeddingId)) embeddingDatasetCount++;
    const vlmId = getDatasetReferenceId(dataset.vlmModelId);
    if (vlmId && matchesId(vlmId)) {
      vlmDatasetCount++;
      const item = items.get(vlmId);
      if (item) item.requiresVision = true;
    }
    const audioId = getDatasetReferenceId(dataset.audioModelId);
    if (audioId && matchesId(audioId)) {
      audioDatasetCount++;
      const item = items.get(audioId);
      if (item) item.requiresAudio = true;
    }
    const videoId = getDatasetReferenceId(dataset.videoModelId);
    if (videoId && matchesId(videoId)) {
      videoDatasetCount++;
      const item = items.get(videoId);
      if (item) item.requiresVideo = true;
    }
  }

  let appCount = 0;
  const processVersionBatch = async (versionIds: string[]) => {
    if (versionIds.length === 0) return;
    const resources = await findPublishedVersionModelResources({
      versionIds: [...new Set(versionIds)],
      modelIds: requestedIds
    });
    for (const versionId of versionIds) {
      appCount += count(
        getAppResourceModelIds(resources.get(versionId)).filter(matchesAppId),
        'appCount'
      );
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
    items: requestedIds.flatMap((id) => {
      const item = items.get(id);
      return item && (item.appCount || item.datasetCount) ? [item] : [];
    }),
    appCount,
    datasetCount,
    embeddingDatasetCount,
    ...(vlmDatasetCount > 0 ? { vlmDatasetCount } : {}),
    ...(audioDatasetCount > 0 ? { audioDatasetCount } : {}),
    ...(videoDatasetCount > 0 ? { videoDatasetCount } : {})
  };
};

/** 沿用影响汇总的判定条件，按资源 ID 排序并仅回表补齐当前页。 */
export const getTeamModelImpactResources = async ({
  teamId,
  modelId,
  resourceType,
  offset,
  pageSize
}: Pick<ModelImpactResourcesQuery, 'modelId' | 'resourceType'> & {
  teamId: string;
  offset: number;
  pageSize: number;
}): Promise<ModelImpactResourcesResponse> => {
  const sourceId = normalizeEntityId(modelId);
  const modelIds = [sourceId];
  const { requestedIds, matchesId, matchesAppId } = await prepareModelImpact({ teamId, modelIds });
  if (requestedIds.length === 0 || (resourceType === 'app' && !matchesAppId(sourceId))) {
    return { total: 0, list: [] };
  }

  const page: { _id: string; publishedVersionId?: string }[] = [];
  let total = 0;
  const count = (_id: string, publishedVersionId?: string) => {
    if (total >= offset && page.length < pageSize) page.push({ _id, publishedVersionId });
    total++;
  };
  if (resourceType === 'app') {
    await forEachPublishedModelReplacementCandidatePage({
      teamId,
      modelIds,
      matchesId: matchesAppId,
      onPage: (apps) =>
        apps.forEach(({ appId, publishedVersionId }) => count(appId, publishedVersionId))
    });
  } else {
    for await (const dataset of iterateDatasetModelReferences({
      teamId,
      modelIds,
      sortById: true
    })) {
      if (getDatasetReferenceIds(dataset).some(matchesId)) count(String(dataset._id));
    }
  }

  if (page.length === 0) return { total, list: [] };
  const ids = page.map(({ _id }) => _id);
  const resources = await (resourceType === 'app'
    ? findPublishedAppListInfo(teamId, page)
    : findDatasetModelReferenceBasicInfoByIds(teamId, ids));
  const byId = new Map(resources.map((resource) => [resource.id, resource]));
  return {
    total,
    list: ids.map((id) => byId.get(id)).filter((resource) => resource !== undefined)
  };
};

/** 仅判断是否存在任意受影响的知识库或已发布应用，在数据库游标命中首条记录后立即关闭并返回。 */
export const hasTeamModelImpact = async ({
  teamId,
  modelIds
}: ImpactQuery): Promise<{ exists: boolean }> => {
  const { requestedIds, matchesId, matchesAppId } = await prepareModelImpact({
    teamId,
    modelIds
  });
  const exists = await teamUsesAnyModel({
    teamId,
    modelIds: requestedIds,
    matchesModelId: matchesId,
    matchesAppModelId: matchesAppId
  });
  return { exists };
};

/** 按稳定 _id 游标分页读取候选发布应用，每页只加载当页版本的资源快照，避免整团队入内存。 */
export const forEachPublishedModelReplacementCandidatePage = async ({
  teamId,
  modelIds,
  matchesId,
  onPage
}: {
  teamId: string;
  modelIds: string[];
  matchesId: (modelId: string) => boolean;
  onPage: (candidates: PublishedModelReplacementCandidate[]) => Promise<void> | void;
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
    const resources = await findPublishedVersionModelResources({ versionIds, modelIds });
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
