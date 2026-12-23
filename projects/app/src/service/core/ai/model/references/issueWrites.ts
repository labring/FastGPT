import type { AppResourcesType } from '@fastgpt/global/core/app/type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { findDeletedModelSummaries } from '@fastgpt/service/core/ai/model/deleted';
import { computeAppModelIssues } from '@fastgpt/service/core/ai/model/issue';
import { getAppResourceModelIds } from '@fastgpt/service/core/app/resource/utils';

/** 基于最终发布资源计算问题，仅对目录中缺失的模型按 ID 点查其原类型。 */
export const computeCurrentAppModelIssues = async ({
  teamId,
  resources,
  lookup,
  tx
}: {
  teamId: string;
  resources: AppResourcesType;
  lookup: Parameters<typeof computeAppModelIssues>[0]['lookup'];
  tx: DbSession;
}) => {
  const modelIds = getAppResourceModelIds(resources);
  const missingIds = modelIds.filter((id) => !lookup.byId.has(id));
  const deleted =
    missingIds.length > 0
      ? await findDeletedModelSummaries({ modelIds: missingIds, teamId, tx })
      : [];
  return computeAppModelIssues({
    modelIds,
    lookup,
    deletedModelTypeById: new Map(deleted.map(({ _id, type }) => [_id, type]))
  });
};
