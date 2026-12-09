import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import type { ModelCatalogScope } from './entity';

/**
 * 模型写入和目录修订号原子提交；同一目录的写入通过版本记录串行化。
 * 回调仅允许事务内数据库操作，渠道等外部 I/O 必须在提交后由生命周期层执行。
 */
export const runModelTransaction = <T>(
  context: ModelCatalogScope,
  write: (tx: DbSession) => Promise<T>
) =>
  runInTransaction(
    async (tx) => {
      await injectRepo(AIModelCatalogRepoToken).incrementRevision({ scope: context, tx });
      return write(tx);
    },
    {
      repos: [AIModelCatalogRepoToken, AIModelRepoToken],
      readConsistency: 'snapshot',
      writeDurability: 'majority'
    }
  );
