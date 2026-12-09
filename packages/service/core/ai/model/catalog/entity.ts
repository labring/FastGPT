import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import type { AIModelCatalogScope } from '@fastgpt/dal/db/repos/aiModelCatalog/repo.type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import type { ModelDefaultIds } from '@fastgpt/global/core/ai/model/default';

/** 运行时模型目录必须显式声明作用域；团队目录不能缺省成系统目录。 */
export type ModelCatalogScope = AIModelCatalogScope;

/** 在调用方提供的事务中递增目录版本，不自行决定业务事务边界。 */
export const incrementModelCatalogRevision = (context: ModelCatalogScope, tx: DbSession) =>
  injectRepo(AIModelCatalogRepoToken).incrementRevision({ scope: context, tx });

/** 读取目录中的系统默认槽位；没有记录时返回空配置，由运行时按模型类型回退。 */
export const findSystemDefaultModelIds = (tx?: DbSession): Promise<ModelDefaultIds> =>
  injectRepo(AIModelCatalogRepoToken).findSystemDefaultModelIds({ tx });

/** 写入目录中的系统默认槽位；透传上层事务，不单独修改目录修订号。 */
export const upsertSystemDefaultModelIds = (defaultModelIds: ModelDefaultIds, tx?: DbSession) =>
  injectRepo(AIModelCatalogRepoToken).upsertSystemDefaultModelIds({ defaultModelIds, tx });

/** 主节点上的权威修订号；线性化读取失败时不能把旧进程缓存当成最新目录。 */
export const readModelCatalogRevision = (context: ModelCatalogScope): Promise<number> =>
  injectRepo(AIModelCatalogRepoToken).readRevision({ scope: context });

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
