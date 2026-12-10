import { getErrText } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import { systemMigrationLimits } from '@fastgpt/global/migration/constants';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import { AIModelCollectionName } from '@fastgpt/service/core/ai/model/constants';
import { createMigrationTranslator } from '@/migration/i18n';
import { createMongoIndexCleanupMigration } from '@/migration/mongoIndexCleanup';
import type { SystemMigrationContext } from '@/migration/registry';

const messageKeys = {
  replacementBuildFailed: i18nT(
    'system_migration:migrations.20261209_cleanup_mongo_indexes.errors.replacementBuildFailed'
  ),
  signatureMismatch: i18nT(
    'system_migration:migrations.20261209_cleanup_mongo_indexes.errors.signatureMismatch'
  ),
  waitAborted: i18nT(
    'system_migration:migrations.20261209_cleanup_mongo_indexes.errors.waitAborted'
  ),
  skipDisabled: i18nT(
    'system_migration:migrations.20261209_cleanup_mongo_indexes.errors.skipDisabled'
  ),
  deferred: i18nT('system_migration:migrations.20261209_cleanup_mongo_indexes.errors.deferred'),
  inspectFailed: i18nT(
    'system_migration:migrations.20261209_cleanup_mongo_indexes.errors.inspectFailed'
  ),
  dropFailed: i18nT('system_migration:migrations.20261209_cleanup_mongo_indexes.errors.dropFailed'),
  replacementNotReady: i18nT(
    'system_migration:migrations.20261209_cleanup_mongo_indexes.errors.replacementNotReady'
  ),
  cleanupFailed: i18nT(
    'system_migration:migrations.20261209_cleanup_mongo_indexes.errors.cleanupFailed'
  ),
  indexStillExists: i18nT(
    'system_migration:migrations.20261209_cleanup_mongo_indexes.errors.indexStillExists'
  ),
  validateFailed: i18nT(
    'system_migration:migrations.20261209_cleanup_mongo_indexes.errors.validateFailed'
  ),
  validationFailed: i18nT(
    'system_migration:migrations.20261209_cleanup_mongo_indexes.errors.validationFailed'
  )
} as const;

const cleanup = createMongoIndexCleanupMigration({
  entries: [
    { indexName: 'scope_1_model_1', key: { scope: 1, model: 1 }, scope: ModelScopeEnum.system },
    {
      indexName: 'scope_1_tmbId_1_model_1',
      key: { scope: 1, tmbId: 1, model: 1 },
      scope: ModelScopeEnum.team
    }
  ].map(({ indexName, key, scope }) => ({
    collectionName: AIModelCollectionName,
    datasource: 'main',
    indexName,
    key,
    options: { unique: true, partialFilterExpression: { scope } },
    requiredIndexes: [
      {
        key: { ...key, deleteTime: 1 },
        options: { unique: true, partialFilterExpression: { scope, deleteTime: null } }
      }
    ],
    reason: 'Preserve original names on soft-deleted models'
  }))
});

/** 停止旧版写入节点后执行。补建和精确退役均可幂等重跑，无需保存断点。 */
export const cleanupLegacyModelIndexes = async (context: SystemMigrationContext) => {
  const { t } = await createMigrationTranslator();
  const errorMessage = (key: keyof typeof messageKeys, error?: unknown) => {
    const message = t(messageKeys[key]);
    const detail: unknown = getErrText(error);
    return typeof detail === 'string' && detail
      ? `${message}\n${detail}`.slice(0, systemMigrationLimits.maxErrorMessageLength)
      : message;
  };

  await context.assertActive();
  try {
    const collection = coreMongoCollections.find(({ name }) => name === AIModelCollectionName);
    if (!collection)
      throw new Error(`Missing MongoDB index declaration for ${AIModelCollectionName}`);
    const { errors } = await syncMongoCollectionIndexes({
      client: connectionMongo,
      collections: [collection],
      logger: context.logger
    });
    if (errors.length > 0) throw new Error(errors.map(({ error }) => error).join('\n'));
  } catch (error) {
    context.signal.throwIfAborted();
    return context.fail({ message: errorMessage('replacementBuildFailed', error) });
  }

  const result = await cleanup(context, errorMessage);
  if (result.skippedCount !== 0) {
    return context.fail({
      message: errorMessage('signatureMismatch')
    });
  }
  return result;
};
import { syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
