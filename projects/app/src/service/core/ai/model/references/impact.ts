import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import {
  ReplaceableModelTypeSchema,
  type ModelImpactItem
} from '@fastgpt/global/openapi/core/ai/model/references';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { teamUsesAnyModel } from '@fastgpt/service/core/ai/model/references/orchestration';
import { getAppResourceModelIds } from '@fastgpt/service/core/app/resource/utils';
import {
  findPublishedVersionModelResources,
  findTeamPublishedAppPointerPage,
  iterateTeamPublishedVersionIds
} from '@fastgpt/service/core/app/resourceLookup';
import {
  getDatasetReferenceId,
  getDatasetReferenceIds,
  iterateDatasetModelReferences
} from '@fastgpt/service/core/dataset/entity';
import { createReferenceModelLookup } from './reference';

export type PublishedModelReplacementCandidate = {
  appId: string;
  publishedVersionId: string;
};

const versionBatchSize = 1000;
const appScanPageSize = 500;

type ImpactQuery = { teamId: string; modelIds?: string[] };

const prepareModelImpact = async ({ teamId, modelIds }: ImpactQuery) => {
  const handle = await getTeamModelHandle({ teamId });
  const lookup = createReferenceModelLookup(handle.getAllModels());
  const supportsReplacement = (id: string) => {
    const model = lookup.byId.get(id);
    return !model || ReplaceableModelTypeSchema.safeParse(model.type).success;
  };
  const requestedIds =
    modelIds && new Set(modelIds.map(normalizeEntityId).filter(supportsReplacement));
  const matchesId = (id: string) =>
    requestedIds ? requestedIds.has(id) : lookup.isMissingModelId(id);
  // 发布快照只记录模型 ID。目录缺失的引用计入失效，槽位类型在执行替换时判断。
  const matchesAppId = (id: string) =>
    matchesId(id) && lookup.byId.get(id)?.type !== ModelTypeEnum.embedding;

  return { lookup, requestedIds, matchesId, matchesAppId };
};

/** 按当前发布版本的资源快照及知识库模型槽位流式统计受影响资源。 */
export const getTeamModelImpactSummary = async ({ teamId, modelIds }: ImpactQuery) => {
  const { lookup, requestedIds, matchesId, matchesAppId } = await prepareModelImpact({
    teamId,
    modelIds
  });
  if (requestedIds?.size === 0) {
    return { items: [], appCount: 0, datasetCount: 0, embeddingDatasetCount: 0 };
  }
  const requestedIdList = requestedIds && [...requestedIds];
  const items = new Map<string, ModelImpactItem>();
  const getItem = (modelId: string): ModelImpactItem => {
    const cached = items.get(modelId);
    if (cached) return cached;
    const model = lookup.byId.get(modelId);
    const item: ModelImpactItem = {
      modelId,
      status: !model
        ? 'invalid'
        : !model.isActive
          ? 'disabled'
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
    const matchingIds = new Set(ids);
    for (const id of matchingIds) getItem(id)[field]++;
    return Number(matchingIds.size > 0);
  };

  let datasetCount = 0;
  let embeddingDatasetCount = 0;
  for await (const dataset of iterateDatasetModelReferences({
    teamId,
    modelIds: requestedIdList
  })) {
    datasetCount += count(getDatasetReferenceIds(dataset).filter(matchesId), 'datasetCount');
    const embeddingId = getDatasetReferenceId(dataset.vectorModelId);
    if (embeddingId && matchesId(embeddingId)) embeddingDatasetCount++;
  }

  let appCount = 0;
  const processVersionBatch = async (versionIds: string[]) => {
    if (versionIds.length === 0) return;
    const resources = await findPublishedVersionModelResources({
      versionIds: [...new Set(versionIds)],
      modelIds: requestedIdList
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
    items: requestedIds
      ? [...requestedIds].map((id) => items.get(id)).filter((item) => item !== undefined)
      : [...items.values()],
    appCount,
    datasetCount,
    embeddingDatasetCount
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
    modelIds: requestedIds && [...requestedIds],
    matchesModelId: matchesId,
    matchesAppModelId: matchesAppId
  });
  return { exists };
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
