import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import { ModelStatusProbeRecordRepoToken } from '@fastgpt/dal/db/repos/modelStatusProbeRecord/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import type { ModelCatalogScope } from './entity';
import { refreshModelCatalogVersion } from './version';

/** 在调用方提供的事务中递增目录修订号，并在事务提交后刷新对应作用域的 Redis 缓存版本。 */
export const incrementModelCatalogRevision = async ({
  scope,
  tx
}: {
  scope: ModelCatalogScope;
  tx: DbSession;
}) => {
  const revision = await injectRepo(AIModelCatalogRepoToken).incrementRevision({ scope, tx });
  tx.afterCommit(() => refreshModelCatalogVersion(scope));
  return revision;
};

/**
 * 模型写入和目录修订号原子提交；同一目录的写入通过版本记录串行化。
 * 回调仅允许事务内数据库操作，渠道等外部 I/O 必须在提交后由生命周期层执行。
 */
export const runModelTransaction = <T>(
  context: ModelCatalogScope,
  write: (tx: DbSession, revision: number) => Promise<T>
) =>
  runInTransaction(
    async (tx) => {
      const revision = await incrementModelCatalogRevision({ scope: context, tx });
      return write(tx, revision);
    },
    {
      repos: [
        AIModelCatalogRepoToken,
        AIModelRepoToken,
        // 删除/导入级联清理与模型写入同事务原子提交：权限、探测记录与团队/成员状态校验仓储一并在场，混合模式统一路由主方言
        ResourcePermissionRepoToken,
        ModelStatusProbeRecordRepoToken,
        TeamMemberRepoToken,
        TeamRepoToken
      ],
      readConsistency: 'snapshot',
      writeDurability: 'majority'
    }
  );
