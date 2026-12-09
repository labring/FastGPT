import { LangEnum } from '@fastgpt/global/common/i18n/type';
import { i18nT, parseLocale } from '@fastgpt/global/common/i18n/utils';
import { createServerTranslator } from '@fastgpt/service/common/i18n/server';
import { generatedLoaders } from '@fastgpt/web/i18n/resourceLoaders.generated';

const messageKeys = {
  snapshotWithoutCheckpoint: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.snapshotWithoutCheckpoint'
  ),
  tooManyFailedRecords: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.tooManyFailedRecords'
  ),
  unresolvedSourceRecords: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.unresolvedSourceRecords'
  ),
  mongoUnavailable: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.mongoUnavailable'
  ),
  invalidSourceId: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.invalidSourceId'
  ),
  invalidLegacyTaskId: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.invalidLegacyTaskId'
  ),
  invalidLegacyDataId: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.invalidLegacyDataId'
  ),
  usageIdConflict: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.usageIdConflict'
  ),
  billingOwnerOrNameMissing: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.billingOwnerOrNameMissing'
  ),
  embeddingModelMissing: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.embeddingModelMissing'
  ),
  frozenSourceDisappeared: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.frozenSourceDisappeared'
  ),
  receiptChanged: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.receiptChanged'
  ),
  preparedReceiptInvalid: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.preparedReceiptInvalid'
  ),
  preparedTargetMismatch: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.preparedTargetMismatch'
  ),
  preparedSkipUnverified: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.preparedSkipUnverified'
  ),
  preparedRoundMismatch: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.preparedRoundMismatch'
  ),
  roundMissing: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.roundMissing'
  ),
  documentScopeMismatch: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.documentScopeMismatch'
  ),
  datasetTeamMismatch: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.datasetTeamMismatch'
  ),
  folderCannotTrain: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.folderCannotTrain'
  ),
  documentRoundConflict: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.documentRoundConflict'
  ),
  dataScopeMismatch: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.dataScopeMismatch'
  ),
  qaTextEmpty: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.qaTextEmpty'
  ),
  indexDataIdMissing: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.indexDataIdMissing'
  ),
  indexDataMissing: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.indexDataMissing'
  ),
  rebuildTargetNeverIndexed: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.rebuildTargetNeverIndexed'
  ),
  indexStateUnknown: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.indexStateUnknown'
  ),
  frozenDataMissing: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.frozenDataMissing'
  ),
  rebuildIndexesMissing: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.rebuildIndexesMissing'
  ),
  unrecognizedDataStatus: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.unrecognizedDataStatus'
  ),
  legacyDataInputMissing: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.legacyDataInputMissing'
  ),
  legacyTaskInputMissing: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.legacyTaskInputMissing'
  ),
  legacyImageScopeMismatch: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.legacyImageScopeMismatch'
  ),
  privateStorageRequired: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.privateStorageRequired'
  ),
  rebuildErrorMissing: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.rebuildErrorMissing'
  ),
  targetIdConflict: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.targetIdConflict'
  ),
  dataChangedBeforeCommit: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.dataChangedBeforeCommit'
  ),
  stoppedJobErrorMissing: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.stoppedJobErrorMissing'
  ),
  frozenSourceMissing: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.frozenSourceMissing'
  ),
  incompleteSnapshot: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.incompleteSnapshot'
  ),
  invalidRecordField: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.invalidRecordField'
  ),
  legacyIndexTaskMissing: i18nT(
    'system_migration:migrations.20261125_migrate_dataset_document_training.errors.legacyIndexTaskMissing'
  )
} as const;

let translator: Awaited<ReturnType<typeof createServerTranslator>> | undefined;

/** 后台 Runner 按 App 进程语言加载翻译，失败记录保存渲染后的消息。 */
export const loadTrainingMigrationErrorTranslations = async () => {
  translator ??= await createServerTranslator({
    locale: parseLocale(Intl.DateTimeFormat().resolvedOptions().locale) ?? LangEnum.en,
    namespaces: ['system_migration'],
    resourceLoaders: generatedLoaders
  });
};

/** 标识、阶段名和字段名原样传给现有 i18n 插值。 */
export const trainingMigrationError = (key: keyof typeof messageKeys, detail?: string): string => {
  if (!translator) throw new Error('Training migration error translations have not been loaded');
  return translator.t(messageKeys[key], { detail });
};
