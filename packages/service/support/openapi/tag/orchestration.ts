import { injectRepo } from '@fastgpt/dal/db/container';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { OpenApiTagRepoToken } from '@fastgpt/dal/db/repos/openApiTag/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import type { OpenApiTagType } from '@fastgpt/global/openapi/support/openapi/tag';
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
    ...(withKeyCount
      ? {
          countKeysByTagIds: async ({
            teamId: queryTeamId,
            tmbId: queryTmbId,
            tagIds,
            tx: countTx
          }) => {
            const counts = await injectRepo(OpenApiRepoToken).countPersonalKeysByTagIds({
              teamId: queryTeamId,
              tmbId: queryTmbId,
              tagIds,
              tx: countTx,
              useReadReplica
            });
            return new Map(counts.map((item) => [item.tagId, item.count]));
          }
        }
      : {}),
    tx,
    useReadReplica
  });

/**
 * 删除当前成员的标签并解绑其名下的个人 API Key。
 * 外部传入 `tx` 时直接复用；未传入时在编排层按涉及仓储开启事务，确保删除与解绑原子提交或回滚。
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
      unbindFromOpenApis: async ({
        teamId: unbindTeamId,
        tmbId: unbindTmbId,
        tagId: unbindTagId,
        tx: unbindTx
      }) => {
        await injectRepo(OpenApiRepoToken).unbindTagFromPersonalKeys({
          teamId: unbindTeamId,
          tmbId: unbindTmbId,
          tagId: unbindTagId,
          tx: unbindTx
        });
      },
      tx: activeTx
    });

  if (tx !== undefined) {
    return execute(tx);
  }

  return runInTransaction(execute, {
    repos: [OpenApiTagRepoToken, OpenApiRepoToken]
  });
};
