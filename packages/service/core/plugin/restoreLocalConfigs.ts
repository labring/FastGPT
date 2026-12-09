import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemModerationPluginRepoToken } from '@fastgpt/dal/db/repos/systemModerationPlugin/repo';
import { SystemPluginToolRepoToken } from '@fastgpt/dal/db/repos/systemPluginTool/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { SystemToolCodec } from '@fastgpt/global/core/app/tool/systemTool/codec';

/** Restore local soft-uninstall markers only for packages whose remote installation succeeded. */
export const restoreLocalPluginConfigs = async ({
  pluginIds,
  tx
}: {
  pluginIds: string[];
  tx?: DbSession;
}) => {
  if (pluginIds.length === 0) return;

  const pluginPrefixes = pluginIds.map((id) => SystemToolCodec.getDBPluginId(id));
  const execute = async (activeTx: DbSession) => {
    // 1. 先恢复被软卸载的审查插件记录（保留凭据且维持未启用态）。
    await injectRepo(SystemModerationPluginRepoToken).restoreDeleted({
      data: { pluginIds },
      tx: activeTx
    });

    // 2. 在同一事务内恢复系统工具及其子工具的 Offline 状态，任一步失败整体回滚。
    await injectRepo(SystemPluginToolRepoToken).restoreOfflineByPluginPrefixes({
      pluginPrefixes,
      tx: activeTx
    });
  };

  if (tx !== undefined) {
    await execute(tx);
    return;
  }

  await runInTransaction(execute, {
    repos: [SystemModerationPluginRepoToken, SystemPluginToolRepoToken]
  });
};
