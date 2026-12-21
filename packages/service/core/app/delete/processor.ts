import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import type { AppDeleteNodeDTO } from '@fastgpt/dal/db/repos/app/repo.type';
import type { Processor } from '@fastgpt/dal/redis/bullmq';
import type { AppDeleteJobData } from './index';
import { findAppAndAllChildren, deleteAppDataProcessor } from '../controller';
import { batchRun } from '@fastgpt/global/common/system/utils';
import { getLogger, LogCategories } from '../../../common/logger';

const logger = getLogger(LogCategories.MODULE.APP.FOLDER);

const deleteApps = async ({ teamId, apps }: { teamId: string; apps: AppDeleteNodeDTO[] }) => {
  // 每个 App 使用独立 Source Lease；任务内串行用于限制外部资源清理压力。
  const results = await batchRun({
    arr: apps,
    fn: async (app) => {
      await deleteAppDataProcessor({ app, teamId });
    },
    batchSize: 1
  });

  return results.flat();
};

export type AppDeleteProcessorJob = Pick<Parameters<Processor<AppDeleteJobData>>[0], 'data'>;

export const appDeleteProcessor = (async (job: AppDeleteProcessorJob) => {
  const { teamId, appId } = job.data;
  const startTime = Date.now();

  logger.info('App delete started', { teamId, appId });

  try {
    // 1. 查找应用及其所有子应用
    const apps = await findAppAndAllChildren({
      teamId,
      appId,
      fields: '_id type avatar'
    });

    if (!apps || apps.length === 0) {
      logger.warn('App not found for deletion', { teamId, appId });
      return;
    }

    // 2. 安全检查：确保所有要删除的应用都已标记为 deleteTime
    const markedForDelete = await injectRepo(AppRepoToken).listDeletedIdsByIds({
      teamId: String(teamId),
      ids: apps.map((app) => String(app._id))
    });

    if (markedForDelete.length !== apps.length) {
      logger.warn('App delete safety check mismatch', {
        markedCount: markedForDelete.length,
        totalCount: apps.length,
        markedAppIds: markedForDelete,
        totalAppIds: apps.map((app) => app._id)
      });
      throw new Error('App delete safety check mismatch');
    }

    const childrenLen = apps.length - 1;
    const appIds = apps.map((app) => app._id);

    // 3. 执行真正的删除操作（只删除已经标记为 deleteTime 的数据）
    await deleteApps({
      teamId,
      apps
    });

    logger.info('App delete completed', {
      teamId,
      appId,
      childCount: childrenLen,
      durationMs: Date.now() - startTime,
      totalApps: appIds.length,
      appIds
    });
  } catch (error: any) {
    logger.error('App delete failed', { teamId, appId, error });
    throw error;
  }
}) satisfies Processor<AppDeleteJobData>;
