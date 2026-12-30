import type { ApiRequestProps } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import { assertWritableDataset } from '@fastgpt/service/core/dataset/externalDataset/service';
import { ManagePermissionVal } from '@fastgpt/global/support/permission/constant';
import { enableDatasetCollectionPermissions } from '@fastgpt/service/support/permission/collection/enable';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  EnableCollectionPermissionBodySchema,
  EnableCollectionPermissionResponseSchema,
  type EnableCollectionPermissionBody,
  type EnableCollectionPermissionResponse
} from '@fastgpt/global/openapi/core/dataset/api';

/**
 * 启用 dataset 的 collection 级权限：物化该 dataset 全部 collection 快照，成功后置位开关。
 *
 * 权限：dataset `manage` 及以上（开关会改变整个知识库的权限解析模式，需知识库管理员操作）。
 * 语义：开关是 collection 级自定义权限的唯一入口；未启用时相关写路径（配置协作者 / 独立态 move /
 * 恢复继承 / 创建独立态 collection）都会被拒绝并提示先开启。
 *
 * 请求内分批物化，最后才启用。中断时沿用知识库权限，后台从已提交的断点继续。
 */
async function handler(
  req: ApiRequestProps<EnableCollectionPermissionBody>
): Promise<EnableCollectionPermissionResponse> {
  const { datasetId } = parseApiInput({
    req,
    bodySchema: EnableCollectionPermissionBodySchema
  }).body;

  const { teamId, tmbId, dataset } = await authDataset({
    req,
    authToken: true,
    datasetId,
    per: ManagePermissionVal
  });
  assertWritableDataset(dataset);

  const { collectionCount } = await enableDatasetCollectionPermissions({
    teamId: String(teamId),
    actorTmbId: tmbId,
    datasetId: String(datasetId)
  });

  return EnableCollectionPermissionResponseSchema.parse({ collectionCount });
}

export default NextAPI(handler);
