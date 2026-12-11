import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { modelStatusProbeRecordService } from '../modelStatus/recordService';

/**
 * 普通删除与 JSON 替换均保留已删除模型的历史元数据，并在同一事务内清理 ACL 和探测历史。
 * 系统模型的 ACL 可分布于多个团队，按全局唯一 modelId 清理，不能只删除操作者所在团队。
 */
export const deleteModelRecords = async (modelIds: string[], tx: DbSession) => {
  if (modelIds.length === 0) return;
  await injectRepo(AIModelRepoToken).softDeleteByIds({ modelIds, tx });
  await injectRepo(ResourcePermissionRepoToken).deleteByResourceIdsAcrossTeams({
    resourceType: PerResourceTypeEnum.model,
    resourceIds: modelIds.map(String),
    tx
  });
  await modelStatusProbeRecordService.deleteByModelIds({
    modelIds,
    tx
  });
};
