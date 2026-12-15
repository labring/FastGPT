import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { createMigrationTranslator } from '@/migration/i18n';

const messageKeys = {
  missingDefaultModel: i18nT(
    'system_migration:migrations.20261208_cleanup_invalid_models_and_init_issues.errors.missingDefaultModel'
  ),
  invalidEmbeddingPlaceholder: i18nT(
    'system_migration:migrations.20261208_cleanup_invalid_models_and_init_issues.errors.invalidEmbeddingPlaceholder'
  ),
  workflowNormalizationFailed: i18nT(
    'system_migration:migrations.20261208_cleanup_invalid_models_and_init_issues.errors.workflowNormalizationFailed'
  ),
  unresolvedToolModelSlots: i18nT(
    'system_migration:migrations.20261208_cleanup_invalid_models_and_init_issues.errors.unresolvedToolModelSlots'
  ),
  missingWorkflowResourceModel: i18nT(
    'system_migration:migrations.20261208_cleanup_invalid_models_and_init_issues.errors.missingWorkflowResourceModel'
  ),
  publishedVersionMissing: i18nT(
    'system_migration:migrations.20261208_cleanup_invalid_models_and_init_issues.errors.publishedVersionMissing'
  ),
  legacyEmbeddingWithoutModelId: i18nT(
    'system_migration:migrations.20261208_cleanup_invalid_models_and_init_issues.errors.legacyEmbeddingWithoutModelId'
  ),
  unknownModelReference: i18nT(
    'system_migration:migrations.20261208_cleanup_invalid_models_and_init_issues.errors.unknownModelReference'
  ),
  concurrentChanges: i18nT(
    'system_migration:migrations.20261208_cleanup_invalid_models_and_init_issues.errors.concurrentChanges'
  ),
  unresolvedReferences: i18nT(
    'system_migration:migrations.20261208_cleanup_invalid_models_and_init_issues.errors.unresolvedReferences'
  )
} as const;

let translator: Awaited<ReturnType<typeof createMigrationTranslator>> | undefined;

export const loadModelMigrationErrorTranslations = async () => {
  translator ??= await createMigrationTranslator();
};

/** 默认槽位名原样保留，方便管理员核对系统模型配置。 */
export const modelMigrationError = (key: keyof typeof messageKeys, slot?: string) => {
  if (!translator) throw new Error('Model migration error translations have not been loaded');
  return translator.t(messageKeys[key], { slot });
};
