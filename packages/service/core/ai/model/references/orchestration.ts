import pLimit from 'p-limit';
import { toUniqueNormalizedIds } from '@fastgpt/global/common/string/entityId';
import { datasetModelSlots } from '@fastgpt/global/core/dataset/constants';
import { getAppResourceModelIds } from '../../../app/resource/utils';
import {
  iteratePublishedVersionModelResources,
  iterateTeamPublishedVersionIds
} from '../../../app/resourceLookup';
import { getDatasetReferenceIds, iterateDatasetModelReferences } from '../../../dataset/entity';

// 每个知识库字段同时匹配字符串和 ObjectId，所有字段合计最多下推 1000 个查询值。
const maxFilteredModels = Math.floor(1000 / (2 * Object.keys(datasetModelSlots).length));

/** 按候选顺序返回团队当前引用的模型。复用游标与并发上限，全部命中才提前结束。 */
export const getTeamReferencedModelIds = async ({
  teamId,
  modelIds
}: {
  teamId: string;
  modelIds: readonly string[];
}): Promise<string[]> => {
  const candidates = toUniqueNormalizedIds(modelIds);
  const pending = new Set(candidates);
  await teamUsesAnyModel({
    teamId,
    // 大集合直接与团队知识库游标及分批的发布版本求交，避免按模型分片反复遍历同一团队。
    modelIds: candidates.length <= maxFilteredModels ? candidates : undefined,
    matchesModelId: (id) => {
      pending.delete(id);
      return pending.size === 0;
    }
  });
  return candidates.filter((id) => !pending.has(id));
};

/** 判断团队的知识库或当前发布应用是否使用任一匹配的模型。 */
export const teamUsesAnyModel = async ({
  teamId,
  modelIds,
  matchesModelId,
  matchesAppModelId = matchesModelId
}: {
  teamId: string;
  modelIds?: string[];
  matchesModelId: (id: string) => boolean;
  matchesAppModelId?: (id: string) => boolean;
}): Promise<boolean> => {
  if (modelIds?.length === 0) return false;

  // 先扫描知识库游标，命中任意一条即关闭游标返回，避免继续扫描应用版本。
  for await (const dataset of iterateDatasetModelReferences({ teamId, modelIds })) {
    if (getDatasetReferenceIds(dataset).some(matchesModelId)) return true;
  }

  let found = false;
  const scanVersionBatch = async (versionIds: string[]) => {
    if (found || versionIds.length === 0) return;
    for await (const resources of iteratePublishedVersionModelResources({ versionIds, modelIds })) {
      if (found) return;
      if (getAppResourceModelIds(resources).some(matchesAppModelId)) {
        found = true;
        return;
      }
    }
  };

  // 首批快速短路探测，未命中再以有界并发扫描后续批次。
  const probeSize = 200;
  const versionBatchSize = 1000;
  const limit = pLimit(4);
  const inFlight = new Set<Promise<void>>();
  let scanFailure: { error: unknown } | undefined;
  let probed = false;
  let pendingBatch: string[] = [];

  const enqueueBatch = async (batch: string[]) => {
    const task = limit(() => scanVersionBatch(batch))
      .catch((error: unknown) => {
        // 后台批次读取失败时保留错误，避免将失败误判为无引用。
        scanFailure ??= { error };
      })
      .finally(() => {
        inFlight.delete(task);
      });
    inFlight.add(task);
    if (inFlight.size >= 4) await Promise.race(inFlight);
  };

  try {
    for await (const versionId of iterateTeamPublishedVersionIds(teamId)) {
      if (found || scanFailure) break;
      pendingBatch.push(versionId);
      if (pendingBatch.length < (probed ? versionBatchSize : probeSize)) continue;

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
  return found;
};
