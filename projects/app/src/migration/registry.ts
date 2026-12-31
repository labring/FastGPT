import type {
  SystemMigrationFailedRecord,
  SystemMigrationFailureInput,
  SystemMigrationProgressInput,
  SystemMigrationResultData
} from '@fastgpt/global/migration/schema';
import type { DbSession } from '@fastgpt/dal/db/types';
import type { ZodType } from 'zod';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import {
  CHAT_INTERACTIVE_CHECKPOINTS_MIGRATION_ID,
  migrateChatInteractiveCheckpoints
} from './tasks/4190/20261210_migrate_chat_interactive_checkpoints';
import { DATASET_STORAGE_MIGRATION_ID } from './tasks/4190/20261213_reconcile_dataset_storage/constants';
import { reconcileDatasetStorage } from './tasks/4190/20261213_reconcile_dataset_storage';
import { cleanupInvalidModelsAndInitIssues } from './tasks/4190/20261208_cleanup_invalid_models_and_init_issues';
import { cleanupLegacyModelIndexes } from './tasks/4190/20261209_cleanup_mongo_indexes';
import { backfillUserExternalAccounts } from './tasks/4190/20261203_backfill_user_external_accounts';
import { cleanupLegacyData } from './tasks/4190/20261229_cleanup_legacy_data';
import { migrateUsageRecords } from './tasks/4190/20261230_migrate_usage_records';
import { cleanupUsageLists } from './tasks/4190/20261230_cleanup_usage_lists';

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
  getCheckpoint: <T>(schema: ZodType<T>, options?: { refresh?: boolean }) => Promise<T | undefined>;
  /** 读取上次失败留下的坏数据，重试时优先处理。 */
  getFailedRecords: () => Promise<SystemMigrationFailedRecord[]>;
  /** 按批替换完整错误快照；必须在推进对应 checkpoint 前调用。 */
  reportFailedRecords: (failedRecords: SystemMigrationFailedRecord[]) => Promise<void>;
  /** 在幂等批次提交后保存恢复位置，或传入同库事务与本次业务变更一起提交。 */
  saveCheckpoint: (checkpoint: Record<string, unknown>, tx?: DbSession) => Promise<void>;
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
    id: CHAT_INTERACTIVE_CHECKPOINTS_MIGRATION_ID,
    version: '4.19.0',
    requiresLegacyMongo: true,
    // 管理员确认旧版本（< 4.19）节点退出后按需手动执行，单遍分批瘦身历史 chatitems 交互卡片与旧断点记忆。
    manual: true,
    nameKey: i18nT(
      'system_migration:migrations.20261210_migrate_chat_interactive_checkpoints.name'
    ),
    descriptionKey: i18nT(
      'system_migration:migrations.20261210_migrate_chat_interactive_checkpoints.description'
    ),
    resultKey: i18nT(
      'system_migration:migrations.20261210_migrate_chat_interactive_checkpoints.result'
    ),
    progressSteps: [
      {
        key: 'scan',
        labelKey: i18nT(
          'system_migration:migrations.20261210_migrate_chat_interactive_checkpoints.scan'
        )
      }
    ],
    run: migrateChatInteractiveCheckpoints
  },
  {
    id: DATASET_STORAGE_MIGRATION_ID,
    version: '4.19.0',
    requiresLegacyMongo: true,
    manual: true,
    nameKey: i18nT('system_migration:migrations.20261213_reconcile_dataset_storage.name'),
    descriptionKey: i18nT(
      'system_migration:migrations.20261213_reconcile_dataset_storage.description'
    ),
    resultKey: i18nT('system_migration:migrations.20261213_reconcile_dataset_storage.result'),
    progressSteps: [
      {
        key: 'chunks',
        labelKey: i18nT('system_migration:migrations.20261213_reconcile_dataset_storage.chunks')
      },
      {
        key: 'vectors',
        labelKey: i18nT('system_migration:migrations.20261213_reconcile_dataset_storage.vectors')
      },
      {
        key: 'files',
        labelKey: i18nT('system_migration:migrations.20261213_reconcile_dataset_storage.files')
      }
    ],
    run: reconcileDatasetStorage
  },
  {
    id: '20261208_cleanup_invalid_models_and_init_issues',
    version: '4.19.0',
    requiresLegacyMongo: true,
    blockStartup: false,
    independent: true,
    nameKey: i18nT(
      'system_migration:migrations.20261208_cleanup_invalid_models_and_init_issues.name'
    ),
    descriptionKey: i18nT(
      'system_migration:migrations.20261208_cleanup_invalid_models_and_init_issues.description'
    ),
    resultKey: i18nT(
      'system_migration:migrations.20261208_cleanup_invalid_models_and_init_issues.result'
    ),
    progressSteps: [
      {
        key: 'preflight',
        labelKey: i18nT(
          'system_migration:migrations.20261208_cleanup_invalid_models_and_init_issues.preflight'
        )
      },
      {
        key: 'appVersions',
        labelKey: i18nT(
          'system_migration:migrations.20261208_cleanup_invalid_models_and_init_issues.appVersions'
        )
      },
      {
        key: 'datasets',
        labelKey: i18nT(
          'system_migration:migrations.20261208_cleanup_invalid_models_and_init_issues.datasets'
        )
      },
      {
        key: 'appIssues',
        labelKey: i18nT(
          'system_migration:migrations.20261208_cleanup_invalid_models_and_init_issues.appIssues'
        )
      },
      {
        key: 'validation',
        labelKey: i18nT(
          'system_migration:migrations.20261208_cleanup_invalid_models_and_init_issues.validation'
        )
      }
    ],
    run: cleanupInvalidModelsAndInitIssues
  },
  {
    id: '20261209_cleanup_mongo_indexes',
    version: '4.19.0',
    requiresLegacyMongo: true,
    // 模型软删除保留原名，必须在业务开始写入前完成旧唯一索引切换。
    blockStartup: true,
    nameKey: i18nT('system_migration:migrations.20261209_cleanup_mongo_indexes.name'),
    descriptionKey: i18nT('system_migration:migrations.20261209_cleanup_mongo_indexes.description'),
    resultKey: i18nT('system_migration:migrations.20261209_cleanup_mongo_indexes.result'),
    progressSteps: [
      {
        key: 'cleanup',
        labelKey: i18nT('system_migration:migrations.20261209_cleanup_mongo_indexes.cleanup')
      },
      {
        key: 'validation',
        labelKey: i18nT('system_migration:migrations.20261209_cleanup_mongo_indexes.validation')
      }
    ],
    run: cleanupLegacyModelIndexes
  },
  {
    id: '20261203_backfill_user_external_accounts',
    version: '4.19.0',
    // 启动后在后台独立分批回填外部认证绑定表；运行期已支持双轨读与 Lazy Backfill，不阻塞业务启动且无迁移前置。
    independent: true,
    requiresLegacyMongo: true,
    nameKey: i18nT('system_migration:migrations.20261203_backfill_user_external_accounts.name'),
    descriptionKey: i18nT(
      'system_migration:migrations.20261203_backfill_user_external_accounts.description'
    ),
    resultKey: i18nT('system_migration:migrations.20261203_backfill_user_external_accounts.result'),
    progressSteps: [
      {
        key: 'users',
        labelKey: i18nT(
          'system_migration:migrations.20261203_backfill_user_external_accounts.users'
        )
      },
      {
        key: 'validation',
        labelKey: i18nT(
          'system_migration:migrations.20261203_backfill_user_external_accounts.validation'
        )
      }
    ],
    run: backfillUserExternalAccounts
  },
  {
    id: '20261229_cleanup_legacy_data',
    version: '4.19.0',
    manual: true,
    requiresLegacyMongo: true,
    nameKey: i18nT('system_migration:migrations.20261229_cleanup_legacy_data.name'),
    descriptionKey: i18nT('system_migration:migrations.20261229_cleanup_legacy_data.description'),
    resultKey: i18nT('system_migration:migrations.20261229_cleanup_legacy_data.result'),
    progressSteps: [
      {
        key: 'uploadLimits',
        labelKey: i18nT('system_migration:migrations.20261229_cleanup_legacy_data.uploadLimits')
      }
    ],
    run: cleanupLegacyData
  },
  {
    id: '20261230_migrate_usage_records',
    version: '4.19.0',
    manual: true,
    requiresLegacyMongo: true,
    nameKey: i18nT('system_migration:migrations.20261230_migrate_usage_records.name'),
    descriptionKey: i18nT('system_migration:migrations.20261230_migrate_usage_records.description'),
    resultKey: i18nT('system_migration:migrations.20261230_migrate_usage_records.result'),
    progressSteps: [
      {
        key: 'preflight',
        labelKey: i18nT('system_migration:migrations.20261230_migrate_usage_records.preflight')
      },
      {
        key: 'items',
        labelKey: i18nT('system_migration:migrations.20261230_migrate_usage_records.items')
      },
      {
        key: 'bills',
        labelKey: i18nT('system_migration:migrations.20261230_migrate_usage_records.bills')
      },
      {
        key: 'validation',
        labelKey: i18nT('system_migration:migrations.20261230_migrate_usage_records.validation')
      }
    ],
    run: migrateUsageRecords
  },
  {
    id: '20261230_cleanup_usage_lists',
    version: '4.19.0',
    manual: true,
    requiresLegacyMongo: true,
    dependsOn: ['20261230_migrate_usage_records'],
    nameKey: i18nT('system_migration:migrations.20261230_cleanup_usage_lists.name'),
    descriptionKey: i18nT('system_migration:migrations.20261230_cleanup_usage_lists.description'),
    resultKey: i18nT('system_migration:migrations.20261230_cleanup_usage_lists.result'),
    progressSteps: [
      {
        key: 'cleanup',
        labelKey: i18nT('system_migration:migrations.20261230_cleanup_usage_lists.cleanup')
      }
    ],
    run: cleanupUsageLists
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
