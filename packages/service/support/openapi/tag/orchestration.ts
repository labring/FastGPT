import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import type { OpenApiTagType } from '@fastgpt/global/openapi/support/openapi/tag';
import { countPersonalOpenApiKeysByTagIds, unbindTagFromPersonalOpenApis } from '../service';
import { openApiTagService } from './service';

/** 返回当前成员的 API Key 标签列表，可选统计绑定 Key 数量。 */
export const listOpenApiTags = ({
  teamId,
  tmbId,
  withKeyCount = false,
  tx,
  useReadReplica
}: {
  teamId: string;
  tmbId: string;
  withKeyCount?: boolean;
  tx?: DbSession;
  useReadReplica?: boolean;
}): Promise<OpenApiTagType[]> =>
  openApiTagService.listTags({
    teamId,
    tmbId,
    ...(withKeyCount ? { countKeysByTagIds: countPersonalOpenApiKeysByTagIds } : {}),
    tx,
    useReadReplica
  });

/**
 * 删除当前成员的标签并解绑其名下的个人 API Key。
 * 外部传入 `tx` 时直接复用；未传入时在编排层开启 Mongo 事务，确保删除与解绑原子提交或回滚。
 */
export const deleteOpenApiTag = ({
  teamId,
  tmbId,
  tagId,
  tx
}: {
  teamId: string;
  tmbId: string;
  tagId: string;
  tx?: DbSession;
}): Promise<void> => {
  const execute = (activeTx: DbSession) =>
    openApiTagService.deleteTag({
      teamId,
      tmbId,
      tagId,
      unbindFromOpenApis: unbindTagFromPersonalOpenApis,
      tx: activeTx
    });

  if (tx !== undefined) {
    return execute(tx);
  }

  // Phase 1A 仅操作 Mongo-only openApiTag 仓储与存量 MongoOpenApi，显式指定 mongo 方言以兼容混合模式；
  // Phase 1B 补齐 oceanbase 实现后切回默认主方言事务。
  return runInTransaction(execute, { dialect: 'mongo' });
};
