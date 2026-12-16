import { exit } from 'process';
import {
  runBackgroundInitializationStep,
  getInitializationErrorLog,
  runInitializationStep
} from '@fastgpt/service/common/system/initError';

export async function registerNodeInstrumentation() {
  try {
    await runInitializationStep({
      step: 'load-proxy',
      action: async () => import('@fastgpt/service/common/proxy')
    });

    const [
      { connectMongo },
      { configureDalRuntime, registerDalRuntimeShutdown },
      { hasLegacyMongoSource },
      { runCoreOceanBaseDdlMigrations },
      { connectionMongo, connectionLogMongo, hasSeparateMongoLogUri, MONGO_URL, MONGO_LOG_URL },
      { systemStartCb },
      { ensureDefaultInstanceConfigInitialized },
      { getInitConfig, initSystemPluginTags, initAppTemplateTypes },
      { initVectorStore },
      { initSystemUser },
      { startCron },
      { preLoadWorker },
      { loadInstalledModels, loadSystemModels },
      { trackTimerProcess },
      { opsPerfTimerProcess },
      { initBullMQWorkers },
      { initS3Buckets },
      { initGeo },
      { instrumentationCheck },
      { getErrText },
      { configureLogger, getLogger, LogCategories },
      { configureMetrics, createRedisRuntimeMetrics },
      { configureTracing },
      { configureRedisRuntime, configureStreamRedisRuntime },
      { serviceEnv },
      { InitialErrorEnum },
      { getReadableSystemResourceInfo },
      { startSystemMigrationRunner },
      { startBusinessAfterSystemMigrations },
      { onDatasetVectorCounted }
    ] = await Promise.all([
      import('@fastgpt/service/common/mongo/init'),
      import('@fastgpt/service/common/db/dalRuntime'),
      import('@fastgpt/service/common/db/dialect'),
      import('@fastgpt/service/common/db/oceanbaseMigrations'),
      import('@fastgpt/service/common/mongo/index'),
      import('@fastgpt/service/common/system/tools'),
      import('@fastgpt/service/common/system/systemInstanceConfig/defaultConfig'),
      import('@/service/common/system'),
      import('@fastgpt/service/common/vectorDB/controller'),
      import('@fastgpt/service/support/user/systemUser'),
      import('@/service/common/system/cron'),
      import('@fastgpt/service/worker/preload'),
      import('@fastgpt/service/core/ai/model/catalog/service'),
      import('@fastgpt/service/common/middle/tracks/processor'),
      import('@fastgpt/service/common/opsPerf/collector'),
      import('@/service/common/bullmq'),
      import('@fastgpt/service/common/s3'),
      import('@fastgpt/service/common/geo'),
      import('@/service/common/system/health'),
      import('@fastgpt/global/common/error/utils'),
      import('@fastgpt/service/common/logger'),
      import('@fastgpt/service/common/metrics'),
      import('@fastgpt/service/common/tracing'),
      import('@fastgpt/dal/redis/runtime'),
      import('@fastgpt/service/env'),
      import('@fastgpt/service/common/system/constants'),
      import('@fastgpt/service/common/system/readableResource'),
      import('@/migration/runner'),
      import('@/migration/startup'),
      import('@fastgpt/service/core/dataset/vectorData/mq')
    ]);

    console.log('System resources detected', getReadableSystemResourceInfo());

    // 初始化日志采集
    await Promise.all([
      runInitializationStep({ step: 'configure-tracing', action: () => configureTracing() }),
      runInitializationStep({ step: 'configure-metrics', action: () => configureMetrics() }),
      runInitializationStep({ step: 'configure-logger', action: () => configureLogger() })
    ]);
    const logger = getLogger(LogCategories.SYSTEM);
    logger.info('Starting system initialization...');

    // 加载配置
    await runInitializationStep({
      step: 'system-start-callback',
      action: () => systemStartCb(),
      logger
    });

    // 先同步装配 DB Runtime 拓扑；Phase 1A 完整应用启动链仍包含依赖 MongoDB 的存量模块（如 systemInstanceConfig、启动迁移），
    // 若配置 DB_DIALECT=oceanbase 但未显式配置伴生 MONGODB_URI，在此立即 fail-fast 给出明确配置提示，
    // 避免跳过 connect-main-mongo 后在 get-init-config 阶段等待 Mongoose buffering 10s 超时
    // （`@fastgpt/dal` 与 `configureDalRuntime()` 自身仍保持纯 OceanBase 独立运行能力）。
    const dbRuntime = await runInitializationStep({
      step: 'configure-db-runtime',
      stage: InitialErrorEnum.MONGO_ERROR,
      action: () => configureDalRuntime({ requireLegacyMongo: true }),
      logger,
      getErrText
    });

    const connectLegacyMongo = hasLegacyMongoSource();

    // 初始化 REDIS/DB/S3
    const streamRedisUrl = serviceEnv.STREAM_REDIS_URL?.trim();
    const hasSeparateStreamRedis =
      Boolean(streamRedisUrl) && streamRedisUrl !== serviceEnv.REDIS_URL.trim();

    await Promise.all([
      runInitializationStep({
        step: 'configure-redis-runtime',
        action: () =>
          configureRedisRuntime({
            redisUrl: serviceEnv.REDIS_URL,
            logger,
            metrics: createRedisRuntimeMetrics()
          }),
        logger,
        getErrText
      }),
      ...(hasSeparateStreamRedis && streamRedisUrl
        ? [
            runInitializationStep({
              step: 'configure-stream-redis-runtime',
              action: () =>
                configureStreamRedisRuntime({
                  redisUrl: streamRedisUrl,
                  logger,
                  metrics: createRedisRuntimeMetrics()
                }),
              logger,
              getErrText
            })
          ]
        : []),
      runInitializationStep({
        step: 'register-dal-shutdown',
        action: () => registerDalRuntimeShutdown({ logger }),
        logger,
        getErrText
      }),
      ...(connectLegacyMongo
        ? [
            runInitializationStep({
              step: 'connect-main-mongo',
              stage: InitialErrorEnum.MONGO_ERROR,
              action: () =>
                connectMongo({
                  db: connectionMongo,
                  url: MONGO_URL
                }),
              logger,
              getErrText,
              meta: {
                mongoUrl: MONGO_URL
              }
            }),
            ...(hasSeparateMongoLogUri && connectionLogMongo !== connectionMongo
              ? [
                  runInitializationStep({
                    step: 'connect-log-mongo',
                    stage: InitialErrorEnum.MONGO_ERROR,
                    action: () =>
                      connectMongo({
                        db: connectionLogMongo,
                        url: MONGO_LOG_URL
                      }),
                    logger,
                    getErrText,
                    meta: {
                      mongoLogUrl: MONGO_LOG_URL
                    }
                  })
                ]
              : [])
          ]
        : []),
      runInitializationStep({
        step: 'init-vector-store',
        stage: InitialErrorEnum.VECTORDB_ERROR,
        action: () => initVectorStore({ onDatasetCounted: onDatasetVectorCounted }),
        logger,
        getErrText
      })
    ]);

    // OceanBase 模式下在首次业务读写（get-init-config / init-system-user / SystemMigrationRunner）之前，
    // 阻塞完成版本化 DDL 迁移，确保全部物理库（main 及独立 log）表结构与账本就绪。
    if (dbRuntime.dialect === 'oceanbase') {
      await runInitializationStep({
        step: 'run-oceanbase-ddl-migrations',
        action: () => runCoreOceanBaseDdlMigrations({ logger }),
        logger,
        getErrText
      });
    }

    // 加载初始化配置（先按需从 defaultConfig.json 原子初始化空白业务域，再发布运行期配置快照）
    await runInitializationStep({
      step: 'init-default-instance-config',
      action: () => ensureDefaultInstanceConfigInitialized(),
      logger,
      getErrText
    });
    await runInitializationStep({
      step: 'get-init-config',
      action: () => getInitConfig(),
      logger,
      getErrText
    });

    // S3 bucket 的下载模式与公开地址依赖实例配置，必须在 get-init-config 之后构造。
    await runInitializationStep({
      step: 'init-s3-buckets',
      stage: InitialErrorEnum.S3_ERROR,
      action: () => initS3Buckets(),
      logger,
      getErrText
    });

    // 初始化系统用户
    await runInitializationStep({
      step: 'init-system-user',
      action: () => initSystemUser(),
      logger,
      getErrText
    });

    await Promise.all([
      // runInitializationStep({
      //   step: 'load-system-tools',
      //   stage: InitialErrorEnum.PLUGIN_ERROR,
      //   action: () => getSystemTools(),
      //   logger,
      //   getErrText
      // }),
      runInitializationStep({
        step: 'init-system-plugin-tags',
        stage: InitialErrorEnum.PLUGIN_ERROR,
        action: () => initSystemPluginTags(),
        logger,
        getErrText
      }),
      runInitializationStep({
        step: 'init-app-template-types',
        action: () => initAppTemplateTypes(),
        logger,
        getErrText
      }),
      runInitializationStep({
        step: 'preload-worker',
        action: () => preLoadWorker(),
        logger,
        getErrText
      }).catch(() => undefined)
    ]);

    await runInitializationStep({
      step: 'init-geo',
      action: () => initGeo(),
      logger,
      getErrText
    });

    const migrationRunner = await runInitializationStep({
      step: 'start-system-migration-runner',
      action: () => startSystemMigrationRunner(),
      logger,
      getErrText
    });

    /**
     * 启动链成功且本节点模型缓存刷新后才启动业务消费者。
     * 无关后台迁移延后执行，避免其耗时或 Redis 名额阻塞关键启动路径。
     */
    const startBusinessServices = async () => {
      // Pro 健康检查必须在实例配置初始化和阻塞迁移完成后执行，避免冷启动时读取缺失配置。
      await runInitializationStep({
        step: 'instrumentation-check',
        action: () => instrumentationCheck(),
        logger,
        getErrText
      });

      const { startAppConfigPolling } = await import('@/service/common/system/configPolling');
      runBackgroundInitializationStep({
        step: 'system-config-polling',
        action: () => startAppConfigPolling(),
        logger,
        getErrText
      });

      await runInitializationStep({
        step: 'init-bullmq-workers',
        stage: InitialErrorEnum.REDIS_ERROR,
        action: () => initBullMQWorkers(),
        logger,
        getErrText
      });
      await runInitializationStep({
        step: 'start-cron',
        action: () => startCron(),
        logger,
        getErrText
      });
      runBackgroundInitializationStep({
        step: 'track-timer-process',
        action: () => trackTimerProcess(),
        logger,
        getErrText
      });
      runBackgroundInitializationStep({
        step: 'ops-perf-timer-process',
        action: () => opsPerfTimerProcess(),
        logger,
        getErrText
      });
      logger.info('System business services are ready');
    };

    const loadModelsAfterMigrations = async () => {
      /**
       * 系统模型必须在配置与阻塞迁移就绪后加载，确保插件地址/凭据读取实例配置权威值，
       * 且加载失败能阻断业务消费者启动。
       */
      await runInitializationStep({
        step: 'load-system-models-after-startup-migrations',
        stage: InitialErrorEnum.PLUGIN_ERROR,
        action: () => loadSystemModels(),
        logger,
        getErrText
      });

      await runInitializationStep({
        step: 'reload-system-models-after-startup-migrations',
        stage: InitialErrorEnum.PLUGIN_ERROR,
        action: () => loadInstalledModels(),
        logger,
        getErrText
      });
    };

    await startBusinessAfterSystemMigrations({
      runner: migrationRunner,
      reloadModels: async () => {
        // 实例配置迁移可能改变存储策略；每个节点都需在业务启动前重新应用，不能只依赖 lease owner。
        await runInitializationStep({
          step: 'reload-system-config-after-startup-migrations',
          action: async () => {
            await getInitConfig();
            initS3Buckets();
          },
          logger,
          getErrText
        });

        await loadModelsAfterMigrations();
      },
      onMigrationsSettled: async () => {
        await getInitConfig();
        await loadModelsAfterMigrations();
      },
      startBusinessServices
    });

    logger.info('System initialized successfully');
  } catch (error) {
    const logPayload = {
      nextRuntime: process.env.NEXT_RUNTIME,
      nodeEnv: process.env.NODE_ENV,
      ...getInitializationErrorLog(error)
    };

    console.error('System initialization failed', logPayload);

    try {
      const { getLogger, LogCategories } = await import('@fastgpt/service/common/logger');
      getLogger(LogCategories.SYSTEM).error('System initialization failed', logPayload);
    } catch (loggerError) {
      console.error('Failed to record system initialization failure', {
        ...getInitializationErrorLog(loggerError)
      });
    }

    exit(1);
  }
}
