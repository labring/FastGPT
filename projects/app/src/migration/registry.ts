import { sandboxMigrationId, systemConfigMigrationId } from '@fastgpt/global/migration/constants';
import { migrateSystemConfigs } from './tasks/4180/20261116_migrate_system_configs';
import type {
  SystemMigrationFailedRecord,
  SystemMigrationFailureInput,
  SystemMigrationProgressInput,
  SystemMigrationResultData
} from '@fastgpt/global/migration/schema';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import type { ZodType } from 'zod';
import { initializeDatasetVectorIndexes } from './tasks/4180/20261022_initialize_dataset_vector_indexes';
import { backfillChatPublishSource } from './tasks/4180/20261104_backfill_chat_publish_source';
import { backfillOpenApiKeyType } from './tasks/4180/20261104_backfill_openapi_key_type';
import { migrateModelPricing } from './tasks/4180/20261120_migrate_model_pricing';
import { cleanApiDatasetSystemRoot } from './tasks/4180/20261120_clean_api_dataset_system_root';
import { cleanupMongoIndexes } from './tasks/4180/20261123_cleanup_mongo_indexes';
import { migrateSandboxToOpenSandbox } from './tasks/4180/20261117_migrate_sandbox_to_opensandbox';
import { cleanupLegacySandboxResources } from './tasks/4180/20261117_cleanup_legacy_sandbox_resources';
import { backfillModelReasoningEffortListMigration } from './tasks/4180/20261125_backfill_model_reasoning_effort_list';
import { cleanupAgentEngineConfig } from './tasks/4180/20261127_cleanup_agent_engine_config';
import { backfillNameSortKey } from './tasks/4180/20261127_backfill_name_sort_key';
import { migrateDatasetDocumentTraining } from './tasks/4180/20261125_migrate_dataset_document_training';

import { migrateSqlFullTextMigration } from './tasks/4180/20261110_migrate_sql_fulltext';
import { alignOutLinkAppOwnership } from './tasks/4181/20261208_align_outlink_app_ownership';
import { reconcileOutLinkChatOwnership } from './tasks/4181/20261208_reconcile_outlink_chat_ownership';
import { SQL_FULL_TEXT_MIGRATION_ID } from '@fastgpt/global/core/dataset/fullText/constants';

export type SystemMigrationLogger = {
  info: (message: string, metadata?: Record<string, unknown>) => void;
  warn: (message: string, metadata?: Record<string, unknown>) => void;
  error: (message: string, metadata?: Record<string, unknown>) => void;
};

export type SystemMigrationProgressStep = {
  /** 任务内永久稳定的机器标识，用于按 key 更新 Mongo 阶段状态。 */
  key: string;
  /** client-only system_migration namespace 中的展示文案。 */
  labelKey: string;
};

/**
 * Runner 注入给脚本的唯一运行时能力。
 * 所有状态写入都由 runId fencing 保护；任务应在每个业务批次前检查 assertActive，
 * 但业务集合本身的重复写入安全仍由脚本的幂等设计负责。
 */
export type SystemMigrationContext = {
  /** 永久稳定的静态任务 ID。 */
  migrationId: string;
  /** 本次 lease 的 fencing token，接管后会变化。 */
  runId: string;
  /** lease 丢失或 runner 停止时触发，长任务应主动响应。 */
  signal: AbortSignal;
  /** 使用调用方提供的 Zod schema 校验持久化 checkpoint。 */
  getCheckpoint: <T>(schema: ZodType<T>) => Promise<T | undefined>;
  /** 读取上次失败留下的坏数据，重试时优先处理。 */
  getFailedRecords: () => Promise<SystemMigrationFailedRecord[]>;
  /** 按批替换完整错误快照；必须在推进对应 checkpoint 前调用。 */
  reportFailedRecords: (failedRecords: SystemMigrationFailedRecord[]) => Promise<void>;
  /** 仅在一个幂等批次完整提交后保存恢复位置。 */
  saveCheckpoint: (checkpoint: Record<string, unknown>) => Promise<void>;
  /** 覆盖式保存面向管理员的最新进度，不记录历史。 */
  reportProgress: (progress: SystemMigrationProgressInput) => Promise<void>;
  /** 在下一批业务写入前确认本次 runId 仍拥有 lease。 */
  assertActive: () => Promise<void>;
  /** 保存可预期错误及最终错误快照，并终止当前执行。 */
  fail: (error: SystemMigrationFailureInput) => Promise<never>;
  logger: SystemMigrationLogger;
};

/** 静态注册项只描述不可变元数据；运行状态全部来自 Mongo。 */
export type SystemMigration = {
  /** 发布后不可修改或复用，推荐 YYYYMMDD_short_semantic_name。 */
  id: string;
  /** 首次引入版本，仅用于页面展示。 */
  version: string;
  nameKey: string;
  descriptionKey: string;
  /** 成功结果的展示模板；任务仅返回并持久化该模板需要的业务参数。 */
  resultKey: string;
  /** 按执行顺序声明全部阶段；展示文案不写入 Mongo。 */
  progressSteps: readonly SystemMigrationProgressStep[];
  /** 业务启动前必须成功；其完整依赖链一并提升到启动阶段。 */
  blockStartup?: boolean;
  /** 启动链完成后竞争集群共享的 3 个名额；与 blockStartup、manual、delay、非空依赖互斥。 */
  independent?: boolean;
  /**
   * 是否在获得租约后延迟执行。
   * 为 true 时，Runner 根据环境变量 SYSTEM_MIGRATION_DELAY_SECONDS 设定的时长延迟执行。
   */
  delay?: boolean;
  /** 管理员确认执行条件后才入队；等待期间跳过该任务继续后续自动任务。 */
  manual?: boolean;
  /**
   * succeeded 之后仍在每轮启动重新执行，用于「声明集合会增长」的任务：Runner 默认永久跳过
   * succeeded，注册表后来新增的成员（例如实例配置的 domain 列表）在老库里永远不会补建，
   * 而 Pro 启动要求成员齐全，表现为升级后商业版后台无法启动。
   * 前提：run 必须自带幂等跳过路径（成员齐全时只做只读校验、不写库），否则每轮都会重写；
   * 重新领取 succeeded 文档不会重置 checkpoint，resumable 任务不应依赖跨轮续跑游标。
   * 不能与 manual 组合：那会把「等管理员确认后才执行」变成每轮自动重跑。
   */
  resumable?: boolean;
  /** 必须先成功的前置任务 ID；只能引用注册表中更早的任务，避免乱序执行和循环依赖。 */
  dependsOn?: readonly string[];
  /** 是否依赖旧版 Mongo 数据源；纯 OceanBase 无旧 Mongo 时直接跳过并收敛为 succeeded。 */
  requiresLegacyMongo?: boolean;
  /** 正常返回可选最终结果；Runner 会在提交 succeeded 时原子持久化。 */
  run: (context: SystemMigrationContext) => Promise<SystemMigrationResultData | void>;
};

/**
 * 未来生产升级任务的唯一有序注册表。
 * 已发布任务只能从尾部追加，禁止修改 ID、顺序、调度模式、依赖或既有函数语义。
 */
export const systemMigrations = [
  {
    id: systemConfigMigrationId,
    version: '4.18.0',
    nameKey: i18nT('system_migration:migrations.20261116_migrate_system_configs.name'),
    descriptionKey: i18nT(
      'system_migration:migrations.20261116_migrate_system_configs.description'
    ),
    resultKey: i18nT('system_migration:migrations.20261116_migrate_system_configs.result'),
    progressSteps: [
      {
        key: 'inspect',
        labelKey: i18nT('system_migration:migrations.20261116_migrate_system_configs.inspect')
      },
      {
        key: 'migrate',
        labelKey: i18nT('system_migration:migrations.20261116_migrate_system_configs.migrate')
      },
      {
        key: 'cleanup',
        labelKey: i18nT('system_migration:migrations.20261116_migrate_system_configs.cleanup')
      },
      {
        key: 'backfill',
        labelKey: i18nT('system_migration:migrations.20261116_migrate_system_configs.backfill')
      },
      {
        key: 'validate',
        labelKey: i18nT('system_migration:migrations.20261116_migrate_system_configs.validate')
      }
    ],
    // 系统配置先迁移成功，后续模型加载与业务启动才能读取完整的生效配置。
    blockStartup: true,
    run: migrateSystemConfigs
  },
  {
    id: '20261120_migrate_model_pricing',
    version: '4.18.0',
    requiresLegacyMongo: true,
    // 启动配置迁移完成后在后台独立执行，不阻塞业务启动或等待其他长任务。
    independent: true,
    nameKey: i18nT('system_migration:migrations.20261120_migrate_model_pricing.name'),
    descriptionKey: i18nT('system_migration:migrations.20261120_migrate_model_pricing.description'),
    resultKey: i18nT('system_migration:migrations.20261120_migrate_model_pricing.result'),
    progressSteps: [
      {
        key: 'stt',
        labelKey: i18nT('system_migration:migrations.20261120_migrate_model_pricing.stt')
      },
      {
        key: 'tts',
        labelKey: i18nT('system_migration:migrations.20261120_migrate_model_pricing.tts')
      },
      {
        key: 'llmTiers',
        labelKey: i18nT('system_migration:migrations.20261120_migrate_model_pricing.llmTiers')
      },
      {
        key: 'validation',
        labelKey: i18nT('system_migration:migrations.20261120_migrate_model_pricing.validation')
      }
    ],
    run: migrateModelPricing
  },
  {
    id: '20261022_initialize_dataset_vector_indexes',
    version: '4.18.0',
    requiresLegacyMongo: true,
    nameKey: i18nT('system_migration:migrations.20261022_initialize_dataset_vector_indexes.name'),
    descriptionKey: i18nT(
      'system_migration:migrations.20261022_initialize_dataset_vector_indexes.description'
    ),
    resultKey: i18nT(
      'system_migration:migrations.20261022_initialize_dataset_vector_indexes.result'
    ),
    progressSteps: [
      {
        key: 'legacyIndex',
        labelKey: i18nT(
          'system_migration:migrations.20261022_initialize_dataset_vector_indexes.legacyIndex'
        )
      },
      {
        key: 'datasets',
        labelKey: i18nT(
          'system_migration:migrations.20261022_initialize_dataset_vector_indexes.datasets'
        )
      }
    ],
    blockStartup: false,
    run: initializeDatasetVectorIndexes
  },
  {
    id: '20261104_backfill_chat_publish_source',
    version: '4.18.0',
    requiresLegacyMongo: true,
    // 仅追加历史来源且无迁移前置，独立调度避免等待普通后台长任务。
    independent: true,
    nameKey: i18nT('system_migration:migrations.20261104_backfill_chat_publish_source.name'),
    descriptionKey: i18nT(
      'system_migration:migrations.20261104_backfill_chat_publish_source.description'
    ),
    resultKey: i18nT('system_migration:migrations.20261104_backfill_chat_publish_source.result'),
    progressSteps: [
      {
        key: 'chats',
        labelKey: i18nT('system_migration:migrations.20261104_backfill_chat_publish_source.chats')
      },
      {
        key: 'chatLogs',
        labelKey: i18nT(
          'system_migration:migrations.20261104_backfill_chat_publish_source.chatLogs'
        )
      },
      {
        key: 'validation',
        labelKey: i18nT(
          'system_migration:migrations.20261104_backfill_chat_publish_source.validation'
        )
      }
    ],
    run: backfillChatPublishSource
  },
  {
    id: '20261104_backfill_openapi_key_type',
    version: '4.18.0',
    requiresLegacyMongo: true,
    independent: true,
    nameKey: i18nT('system_migration:migrations.20261104_backfill_openapi_key_type.name'),
    descriptionKey: i18nT(
      'system_migration:migrations.20261104_backfill_openapi_key_type.description'
    ),
    resultKey: i18nT('system_migration:migrations.20261104_backfill_openapi_key_type.result'),
    progressSteps: [
      {
        key: 'keys',
        labelKey: i18nT('system_migration:migrations.20261104_backfill_openapi_key_type.keys')
      },
      {
        key: 'validation',
        labelKey: i18nT('system_migration:migrations.20261104_backfill_openapi_key_type.validation')
      }
    ],
    run: backfillOpenApiKeyType
  },
  {
    id: '20261123_cleanup_mongo_indexes',
    version: '4.18.0',
    requiresLegacyMongo: true,
    // 独立后台清理历史废弃 Mongo 索引，不阻塞业务启动或等待其他长任务；遵循 MONGO_DEPRECATE_INDEX 开关。
    independent: true,
    nameKey: i18nT('system_migration:migrations.20261123_cleanup_mongo_indexes.name'),
    descriptionKey: i18nT('system_migration:migrations.20261123_cleanup_mongo_indexes.description'),
    resultKey: i18nT('system_migration:migrations.20261123_cleanup_mongo_indexes.result'),
    progressSteps: [
      {
        key: 'cleanup',
        labelKey: i18nT('system_migration:migrations.20261123_cleanup_mongo_indexes.cleanup')
      },
      {
        key: 'validation',
        labelKey: i18nT('system_migration:migrations.20261123_cleanup_mongo_indexes.validation')
      }
    ],
    run: cleanupMongoIndexes
  },
  {
    id: sandboxMigrationId,
    version: '4.18.0',
    requiresLegacyMongo: true,
    manual: true,
    blockStartup: false,
    nameKey: i18nT('system_migration:migrations.20261117_migrate_sandbox_to_opensandbox.name'),
    descriptionKey: i18nT(
      'system_migration:migrations.20261117_migrate_sandbox_to_opensandbox.description'
    ),
    resultKey: i18nT('system_migration:migrations.20261117_migrate_sandbox_to_opensandbox.result'),
    progressSteps: [
      {
        key: 'preflight',
        labelKey: i18nT(
          'system_migration:migrations.20261117_migrate_sandbox_to_opensandbox.preflight'
        )
      },
      {
        key: 'runningDevbox',
        labelKey: i18nT(
          'system_migration:migrations.20261117_migrate_sandbox_to_opensandbox.runningDevbox'
        )
      },
      {
        key: 'stoppedDevbox',
        labelKey: i18nT(
          'system_migration:migrations.20261117_migrate_sandbox_to_opensandbox.stoppedDevbox'
        )
      },
      {
        key: 'legacyArchives',
        labelKey: i18nT(
          'system_migration:migrations.20261117_migrate_sandbox_to_opensandbox.legacyArchives'
        )
      },
      {
        key: 'validation',
        labelKey: i18nT(
          'system_migration:migrations.20261117_migrate_sandbox_to_opensandbox.validation'
        )
      }
    ],
    run: migrateSandboxToOpenSandbox
  },
  {
    id: '20261117_cleanup_legacy_sandbox_resources',
    version: '4.18.0',
    requiresLegacyMongo: true,
    manual: true,
    blockStartup: false,
    dependsOn: [sandboxMigrationId],
    nameKey: i18nT('system_migration:migrations.20261117_cleanup_legacy_sandbox_resources.name'),
    descriptionKey: i18nT(
      'system_migration:migrations.20261117_cleanup_legacy_sandbox_resources.description'
    ),
    resultKey: i18nT(
      'system_migration:migrations.20261117_cleanup_legacy_sandbox_resources.result'
    ),
    progressSteps: [
      {
        key: 'preflight',
        labelKey: i18nT(
          'system_migration:migrations.20261117_cleanup_legacy_sandbox_resources.preflight'
        )
      },
      {
        key: 'cleanupDevboxes',
        labelKey: i18nT(
          'system_migration:migrations.20261117_cleanup_legacy_sandbox_resources.cleanupDevboxes'
        )
      },
      {
        key: 'cleanupLegacyZips',
        labelKey: i18nT(
          'system_migration:migrations.20261117_cleanup_legacy_sandbox_resources.cleanupLegacyZips'
        )
      },
      {
        key: 'validation',
        labelKey: i18nT(
          'system_migration:migrations.20261117_cleanup_legacy_sandbox_resources.validation'
        )
      }
    ],
    run: cleanupLegacySandboxResources
  },
  {
    id: '20261125_backfill_model_reasoning_effort_list',
    version: '4.18.0',
    requiresLegacyMongo: true,
    // 须在所有 App 实例与 fastgpt-plugin 均升级完成后由管理员手动触发执行。
    manual: true,
    blockStartup: false,
    nameKey: i18nT(
      'system_migration:migrations.20261125_backfill_model_reasoning_effort_list.name'
    ),
    descriptionKey: i18nT(
      'system_migration:migrations.20261125_backfill_model_reasoning_effort_list.description'
    ),
    resultKey: i18nT(
      'system_migration:migrations.20261125_backfill_model_reasoning_effort_list.result'
    ),
    progressSteps: [
      {
        key: 'loadPresets',
        labelKey: i18nT(
          'system_migration:migrations.20261125_backfill_model_reasoning_effort_list.loadPresets'
        )
      },
      {
        key: 'backfill',
        labelKey: i18nT(
          'system_migration:migrations.20261125_backfill_model_reasoning_effort_list.backfill'
        )
      },
      {
        key: 'validation',
        labelKey: i18nT(
          'system_migration:migrations.20261125_backfill_model_reasoning_effort_list.validation'
        )
      }
    ],
    run: backfillModelReasoningEffortListMigration
  },
  {
    id: '20261120_clean_api_dataset_system_root',
    version: '4.18.0',
    requiresLegacyMongo: true,
    nameKey: i18nT('system_migration:migrations.20261120_clean_api_dataset_system_root.name'),
    descriptionKey: i18nT(
      'system_migration:migrations.20261120_clean_api_dataset_system_root.description'
    ),
    resultKey: i18nT('system_migration:migrations.20261120_clean_api_dataset_system_root.result'),
    progressSteps: [
      {
        key: 'migrate',
        labelKey: i18nT(
          'system_migration:migrations.20261120_clean_api_dataset_system_root.migrate'
        )
      },
      {
        key: 'validation',
        labelKey: i18nT(
          'system_migration:migrations.20261120_clean_api_dataset_system_root.validation'
        )
      }
    ],
    // 为兼容任意升级顺序（先升 App / 同时升级 / 滚动升级窗口期与旧版 Pro 共存），
    // 不在启动阶段自动删除 SYSTEM_ROOT；由新版 App/Pro 运行时透明兼容，待全部服务升级完毕后由管理员手动触发清理。
    manual: true,
    run: cleanApiDatasetSystemRoot
  },
  {
    id: '20261127_cleanup_agent_engine_config',
    version: '4.18.0',
    requiresLegacyMongo: true,
    // 启动配置迁移完成后独立后台执行，覆盖 4.17 首次升级及已执行过 20261116 的 4.18 灰度/测试环境。
    independent: true,
    nameKey: i18nT('system_migration:migrations.20261127_cleanup_agent_engine_config.name'),
    descriptionKey: i18nT(
      'system_migration:migrations.20261127_cleanup_agent_engine_config.description'
    ),
    resultKey: i18nT('system_migration:migrations.20261127_cleanup_agent_engine_config.result'),
    progressSteps: [
      {
        key: 'cleanup',
        labelKey: i18nT('system_migration:migrations.20261127_cleanup_agent_engine_config.cleanup')
      },
      {
        key: 'validation',
        labelKey: i18nT(
          'system_migration:migrations.20261127_cleanup_agent_engine_config.validation'
        )
      }
    ],
    run: cleanupAgentEngineConfig
  },
  {
    id: '20261127_backfill_name_sort_key',
    version: '4.18.0',
    requiresLegacyMongo: true,
    // 独立后台分批回填团队成员与知识库集合的拼音排序键，不阻塞业务启动；回填完成前查询自动兼容兜底。
    independent: true,
    nameKey: i18nT('system_migration:migrations.20261127_backfill_name_sort_key.name'),
    descriptionKey: i18nT(
      'system_migration:migrations.20261127_backfill_name_sort_key.description'
    ),
    resultKey: i18nT('system_migration:migrations.20261127_backfill_name_sort_key.result'),
    progressSteps: [
      {
        key: 'members',
        labelKey: i18nT('system_migration:migrations.20261127_backfill_name_sort_key.members')
      },
      {
        key: 'collections',
        labelKey: i18nT('system_migration:migrations.20261127_backfill_name_sort_key.collections')
      },
      {
        key: 'validation',
        labelKey: i18nT('system_migration:migrations.20261127_backfill_name_sort_key.validation')
      }
    ],
    run: backfillNameSortKey
  },
  {
    id: '20261125_migrate_dataset_document_training',
    version: '4.18.0',
    requiresLegacyMongo: true,
    manual: true,
    nameKey: i18nT('system_migration:migrations.20261125_migrate_dataset_document_training.name'),
    descriptionKey: i18nT(
      'system_migration:migrations.20261125_migrate_dataset_document_training.description'
    ),
    resultKey: i18nT(
      'system_migration:migrations.20261125_migrate_dataset_document_training.result'
    ),
    progressSteps: [
      {
        key: 'preflight',
        labelKey: i18nT(
          'system_migration:migrations.20261125_migrate_dataset_document_training.preflight'
        )
      },
      {
        key: 'legacyTasks',
        labelKey: i18nT(
          'system_migration:migrations.20261125_migrate_dataset_document_training.legacyTasks'
        )
      },
      {
        key: 'remainingData',
        labelKey: i18nT(
          'system_migration:migrations.20261125_migrate_dataset_document_training.remainingData'
        )
      },
      {
        key: 'verifyPrepared',
        labelKey: i18nT(
          'system_migration:migrations.20261125_migrate_dataset_document_training.verifyPrepared'
        )
      },
      {
        key: 'validation',
        labelKey: i18nT(
          'system_migration:migrations.20261125_migrate_dataset_document_training.validation'
        )
      }
    ],
    run: migrateDatasetDocumentTraining
  },
  {
    id: SQL_FULL_TEXT_MIGRATION_ID,
    version: '4.18.0',
    requiresLegacyMongo: true,
    // 需待集群所有旧版 App/Pro 节点与旧训练消费者升级排空后再手动执行，防止切读后仍有旧写入方产生 NULL 词串。
    manual: true,
    nameKey: i18nT('system_migration:migrations.20261110_migrate_sql_fulltext.name'),
    descriptionKey: i18nT('system_migration:migrations.20261110_migrate_sql_fulltext.description'),
    resultKey: i18nT('system_migration:migrations.20261110_migrate_sql_fulltext.result'),
    progressSteps: [
      {
        key: 'prepare',
        labelKey: i18nT('system_migration:migrations.20261110_migrate_sql_fulltext.prepare')
      },
      {
        key: 'scan',
        labelKey: i18nT('system_migration:migrations.20261110_migrate_sql_fulltext.scan')
      },
      {
        key: 'validation',
        labelKey: i18nT('system_migration:migrations.20261110_migrate_sql_fulltext.validation')
      }
    ],
    run: migrateSqlFullTextMigration
  },
  {
    id: '20261208_align_outlink_app_ownership',
    version: '4.18.1',
    requiresLegacyMongo: true,
    // 启用按应用所属团队查询作用域前，必须先对齐 v4.18.0 root 跨团队写入的历史发布渠道与 Playground 归属。
    blockStartup: true,
    nameKey: i18nT('system_migration:migrations.20261208_align_outlink_app_ownership.name'),
    descriptionKey: i18nT(
      'system_migration:migrations.20261208_align_outlink_app_ownership.description'
    ),
    resultKey: i18nT('system_migration:migrations.20261208_align_outlink_app_ownership.result'),
    progressSteps: [
      {
        key: 'align',
        labelKey: i18nT('system_migration:migrations.20261208_align_outlink_app_ownership.align')
      },
      {
        key: 'validation',
        labelKey: i18nT(
          'system_migration:migrations.20261208_align_outlink_app_ownership.validation'
        )
      }
    ],
    run: alignOutLinkAppOwnership
  },
  {
    id: '20261208_reconcile_outlink_chat_ownership',
    version: '4.18.1',
    requiresLegacyMongo: true,
    // 需待集群所有旧版 App/Pro 节点退出并排空在途对话写入后再由管理员手动执行，
    // 按已绑定渠道 ID 复核并修复滚动升级期间被旧节点 finalizeChatRound 写回旧团队的关联会话归属。
    manual: true,
    blockStartup: false,
    dependsOn: ['20261208_align_outlink_app_ownership'],
    nameKey: i18nT('system_migration:migrations.20261208_reconcile_outlink_chat_ownership.name'),
    descriptionKey: i18nT(
      'system_migration:migrations.20261208_reconcile_outlink_chat_ownership.description'
    ),
    resultKey: i18nT(
      'system_migration:migrations.20261208_reconcile_outlink_chat_ownership.result'
    ),
    progressSteps: [
      {
        key: 'reconcile',
        labelKey: i18nT(
          'system_migration:migrations.20261208_reconcile_outlink_chat_ownership.reconcile'
        )
      },
      {
        key: 'validation',
        labelKey: i18nT(
          'system_migration:migrations.20261208_reconcile_outlink_chat_ownership.validation'
        )
      }
    ],
    run: reconcileOutLinkChatOwnership
  }
] as const satisfies readonly SystemMigration[];

/** 在 runner 启动前验证静态注册表，尽早暴露重复或不稳定的任务 ID。 */
export const validateSystemMigrationRegistry = (migrations: readonly SystemMigration[]): void => {
  const ids = new Set<string>();

  for (const migration of migrations) {
    if (!/^\d{8}_[a-z0-9_]+$/.test(migration.id)) {
      throw new Error(
        `Invalid system migration id "${migration.id}". Expected YYYYMMDD_short_semantic_name.`
      );
    }
    if (ids.has(migration.id)) {
      throw new Error(`Duplicate system migration id: ${migration.id}`);
    }
    for (const dependency of migration.dependsOn ?? []) {
      if (!ids.has(dependency)) {
        throw new Error(
          `System migration ${migration.id} must depend on an earlier registered task: ${dependency}`
        );
      }
    }
    ids.add(migration.id);

    if (migration.manual && migration.delay) {
      throw new Error(`Manual system migration ${migration.id} cannot be delayed`);
    }

    // manual 的语义是「等管理员入队才执行」，resumable 会把它变成每轮自动重跑
    if (migration.manual && migration.resumable) {
      throw new Error(`Manual system migration ${migration.id} cannot be resumable`);
    }

    if (migration.blockStartup && migration.independent) {
      throw new Error(`Blocking system migration ${migration.id} cannot run independently`);
    }

    if (
      migration.independent &&
      (migration.manual || migration.delay || migration.dependsOn?.length)
    ) {
      throw new Error(
        `Independent system migration ${migration.id} cannot be manual, delayed or have dependencies`
      );
    }

    const progressStepKeys = new Set<string>();
    for (const step of migration.progressSteps) {
      if (!step.key || progressStepKeys.has(step.key)) {
        throw new Error(`Invalid or duplicate progress step key "${step.key}" in ${migration.id}`);
      }
      progressStepKeys.add(step.key);
    }
  }
};
