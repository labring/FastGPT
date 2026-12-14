import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import type { AIModelCatalogScope } from '@fastgpt/dal/db/repos/aiModelCatalog/repo.type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';

/** 运行时模型目录必须显式声明作用域；团队目录不能缺省成系统目录。 */
export type ModelCatalogScope = AIModelCatalogScope;

/** 模型、默认配置和修订号必须属于同一个快照，不能将新版本号标记到旧数据上。 */
export const readModelCatalogSnapshot = (context: ModelCatalogScope) =>
  runInTransaction(
    async (tx) => {
      // 活跃事务内禁止同会话并发查询，必须按序先读目录状态再读模型列表。
      const catalog = await injectRepo(AIModelCatalogRepoToken).findByScope({
        scope: context,
        tx
      });
      const models = await injectRepo(AIModelRepoToken).listByScope({
        scope: context,
        sortBy: 'idDesc',
        tx
      });
      return {
        // ModelHandle 保持 `_id DESC` 的运行时顺序；自定义 rank 只用于管理列表展示。
        models,
        defaultModelIds: catalog?.defaultModelIds ?? {},
        revision: catalog?.catalogRevision ?? 0
      };
    },
    {
      repos: [AIModelCatalogRepoToken, AIModelRepoToken],
      readConsistency: 'snapshot',
      writeDurability: 'majority'
    }
  );
