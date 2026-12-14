import {
  getInitializationErrorLog,
  runInitializationStep
} from '@fastgpt/service/common/system/initError';
import { marketplaceEnv } from '@/env';

export async function register() {
  try {
    if (process.env.NEXT_RUNTIME === 'nodejs') {
      await import('@/env');
      const { configureLogger, getLogger, LogCategories } = await import('@/service/logger');
      await runInitializationStep({
        step: 'configure-logger',
        action: () => configureLogger()
      });
      const logger = getLogger(LogCategories.SYSTEM);

      await runInitializationStep({
        step: 'load-proxy',
        action: async () => import('@fastgpt/service/common/proxy'),
        logger
      });

      const { connectMongo, connectionMongo, MONGO_URL } = await import('@/service/mongo');

      await runInitializationStep({
        step: 'connect-main-mongo',
        action: () => connectMongo(connectionMongo, MONGO_URL),
        logger,
        meta: {
          mongoUrl: MONGO_URL
        }
      });

      const { startSupersededRevisionCleanupSweeper } = await import('@/service/plugin/repo');
      await runInitializationStep({
        step: 'start-superseded-revision-cleanup-sweeper',
        action: () => {
          startSupersededRevisionCleanupSweeper();
        },
        logger
      });

      logger.info('Init system success');
    }
  } catch (error) {
    const logPayload = {
      nextRuntime: marketplaceEnv.NEXT_RUNTIME,
      nodeEnv: marketplaceEnv.NODE_ENV,
      ...getInitializationErrorLog(error)
    };

    console.error('Init system error', logPayload);

    try {
      const { getLogger, LogCategories } = await import('@/service/logger');
      getLogger(LogCategories.SYSTEM).error('Init system error', logPayload);
    } catch (loggerError) {
      console.error('Failed to record init system error', {
        ...getInitializationErrorLog(loggerError)
      });
    }
  }
}
