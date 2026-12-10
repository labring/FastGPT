import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { SystemMigrationFailedRecord } from '@fastgpt/global/migration/schema';
import { Types, connectionMongo } from '@fastgpt/service/common/mongo';
import { bridgeDbSessionToClientSession } from '@fastgpt/service/common/mongo/sessionRun';
import type { ModelCatalogScope } from '@fastgpt/service/core/ai/model/catalog/entity';
import { runModelTransaction } from '@fastgpt/service/core/ai/model/catalog/transaction';
import { AIModelCollectionName } from '@fastgpt/service/core/ai/model/constants';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { z } from 'zod';
import { systemMigrationBatchSize } from '@/migration/constants';
import {
  backfillTierMaxInputTokensK,
  MigratedTierListSchema,
  type MigrationPriceTier
} from './utils';

// 冻结 STT / TTS 迁移的最小价格契约，避免未来业务 Schema 改动影响断点重放。
const STTPricingSchema = z.object({
  type: strictEnum(['duration', 'tokens'], {
    reason: 'STT 计价历史迁移冻结契约，未知计价口径必须显式报错等待修复'
  }),
  unitPrice: z.number().nonnegative().optional()
});

const TTSPricingSchema = z.object({
  type: strictEnum(['characters', 'tokens'], {
    reason: 'TTS 计价历史迁移冻结契约，未知计价口径必须显式报错等待修复'
  }),
  unitPrice: z.number().nonnegative().optional(),
  inputPrice: z.number().nonnegative().optional(),
  outputPrice: z.number().nonnegative().optional()
});

const getAIModelCollection = () => connectionMongo.connection.collection(AIModelCollectionName);

const llmTierScopeFilter = {
  scope: ModelScopeEnum.system,
  type: ModelTypeEnum.llm,
  'pricing.tiers': { $exists: true }
};

/** 音频模型（STT/TTS）共享的单条价格类型事务回填：仅补缺失的 type，不改金额或已配置类型。 */
const backfillAudioPricingTypeRecord = async ({
  id,
  modelType,
  defaultType,
  schema
}: {
  id: string;
  modelType: ModelTypeEnum.stt | ModelTypeEnum.tts;
  defaultType: 'duration' | 'characters';
  schema: z.ZodType;
}) => {
  const label = modelType.toUpperCase();
  const collection = getAIModelCollection();
  const filter = { _id: new Types.ObjectId(id), type: modelType };

  /** 迁移专用读取允许旧价格缺少 type；当前业务 Schema 仍要求明确类型。 */
  const needsBackfill = (pricing: unknown) => {
    if (pricing === undefined || pricing === null) return true;
    if (typeof pricing !== 'object' || Array.isArray(pricing))
      throw new Error(`Invalid ${label} pricing object`);
    const value = pricing as Record<string, unknown>;
    if (
      value.type === undefined &&
      (value.inputPrice !== undefined ||
        value.outputPrice !== undefined ||
        value.tiers !== undefined)
    ) {
      throw new Error(`Invalid ${label} pricing object`);
    }
    schema.parse({
      ...value,
      type: value.type === undefined ? defaultType : value.type
    });
    return value.type === undefined;
  };

  const raw = await collection.findOne(filter);
  if (!raw || !needsBackfill(raw.pricing)) return;

  const scope: ModelCatalogScope = (() => {
    if (raw.scope === ModelScopeEnum.system) return { scope: ModelScopeEnum.system };
    if (raw.scope === ModelScopeEnum.team && Types.ObjectId.isValid(String(raw.teamId)))
      return { scope: ModelScopeEnum.team, teamId: String(raw.teamId) };
    throw new Error(`Invalid ${label} model scope`);
  })();

  await runModelTransaction(scope, async (tx) => {
    const session = bridgeDbSessionToClientSession(tx, 'main');
    const current = await collection.findOne(filter, { session });
    if (!current || !needsBackfill(current.pricing)) return;
    if (current.scope !== raw.scope || String(current.teamId) !== String(raw.teamId))
      throw new Error(`${label} model scope changed during migration`);
    const updated = await collection.updateOne(
      { ...filter, pricing: current.pricing === undefined ? { $exists: false } : current.pricing },
      {
        $set:
          current.pricing === undefined || current.pricing === null
            ? { pricing: { type: defaultType } }
            : { 'pricing.type': defaultType }
      },
      { session }
    );
    if (updated.matchedCount !== 1) throw new Error(`${label} pricing changed during migration`);
    const after = await collection.findOne(filter, { session, projection: { pricing: 1 } });
    schema.parse(after?.pricing);
  });
};

/**
 * 旧 STT 单价固定按分钟，仅补缺失的价格类型，不改金额或已配置的 Tokens 类型。
 * 事务重读保护并发编辑，模型与目录修订号原子提交；重放不会覆盖新配置。
 */
export const backfillSTTPricingTypeRecord = (id: string) =>
  backfillAudioPricingTypeRecord({
    id,
    modelType: ModelTypeEnum.stt,
    defaultType: 'duration',
    schema: STTPricingSchema
  });

/**
 * 旧 TTS 单价固定按字符，仅补缺失的价格类型，不改金额或已配置的 Tokens 类型。
 * 事务重读保护并发编辑，模型与目录修订号原子提交；重放不会覆盖新配置。
 */
export const backfillTTSPricingTypeRecord = (id: string) =>
  backfillAudioPricingTypeRecord({
    id,
    modelType: ModelTypeEnum.tts,
    defaultType: 'characters',
    schema: TTSPricingSchema
  });

/**
 * 在单个快照事务内回填系统 LLM 的 K Tokens 阶梯上限并递增目录修订号，
 * 保留旧字段供旧版本选档。
 */
export const migrateTierMaxInputTokensInTransaction = async ({
  signal,
  assertActive
}: {
  signal: AbortSignal;
  assertActive: () => Promise<void>;
}): Promise<{
  scannedCount: number;
  migratedCount: number;
  failures: SystemMigrationFailedRecord[];
}> => {
  let scannedCount = 0;
  const failures: SystemMigrationFailedRecord[] = [];

  const migratedCount = await runInTransaction(
    async (tx) => {
      const session = bridgeDbSessionToClientSession(tx, 'main');
      signal.throwIfAborted();
      const models = await getAIModelCollection()
        .find(llmTierScopeFilter, {
          session,
          projection: { _id: 1, 'pricing.tiers': 1 }
        })
        .sort({ _id: 1 })
        .toArray();

      scannedCount = models.length;
      failures.length = 0;

      const updates: Array<{
        updateOne: {
          filter: Record<string, unknown>;
          update: {
            $set: {
              'pricing.tiers': MigrationPriceTier[];
            };
          };
        };
      }> = [];

      for (const model of models) {
        const rawTiers = model.pricing?.tiers;
        try {
          const { tiers, changed } = backfillTierMaxInputTokensK(rawTiers);
          if (!changed) continue;
          updates.push({
            updateOne: {
              filter: {
                _id: model._id,
                scope: ModelScopeEnum.system,
                type: ModelTypeEnum.llm,
                'pricing.tiers': rawTiers
              },
              update: { $set: { 'pricing.tiers': tiers } }
            }
          });
        } catch {
          failures.push({
            stageKey: 'llmTiers',
            data: { id: String(model._id) },
            reason: {
              message: 'Invalid LLM pricing tiers; repair before retrying'
            }
          });
        }
      }

      if (failures.length > 0 || updates.length === 0) {
        return 0;
      }

      await assertActive();
      const result = await getAIModelCollection().bulkWrite(updates, {
        session,
        ordered: true
      });
      if (result.matchedCount !== updates.length) {
        throw new Error('System model pricing tiers changed during migration');
      }
      await injectRepo(AIModelCatalogRepoToken).incrementRevision({
        scope: { scope: ModelScopeEnum.system },
        tx
      });
      return result.modifiedCount;
    },
    {
      repos: [AIModelCatalogRepoToken, AIModelRepoToken],
      readConsistency: 'snapshot',
      writeDurability: 'majority'
    }
  );

  return { scannedCount, migratedCount, failures };
};

/** 校验全集合指定音频模型类型均具备明确计价类型，覆盖扫描上界之后的新写入或篡改。 */
const validateAudioPricingTypes = async ({
  modelType,
  validTypes
}: {
  modelType: ModelTypeEnum.stt | ModelTypeEnum.tts;
  validTypes: readonly string[];
}): Promise<SystemMigrationFailedRecord[]> => {
  const invalid = await getAIModelCollection()
    .find({ type: modelType, 'pricing.type': { $nin: validTypes } }, { projection: { _id: 1 } })
    .sort({ _id: 1 })
    .limit(systemMigrationBatchSize)
    .toArray();

  const label = modelType.toUpperCase();
  return invalid.map(({ _id }) => ({
    stageKey: 'validation',
    data: { id: String(_id), modelType },
    reason: { message: `${label} pricing type is missing or invalid; repair before retrying` }
  }));
};

/** 校验全集合 STT 价格均具备明确计价类型，覆盖扫描上界之后的新写入或篡改。 */
export const validateBackfilledSTTPricingTypes = () =>
  validateAudioPricingTypes({ modelType: ModelTypeEnum.stt, validTypes: ['duration', 'tokens'] });

/** 校验全集合 TTS 价格均具备明确计价类型，覆盖扫描上界之后的新写入或篡改。 */
export const validateBackfilledTTSPricingTypes = () =>
  validateAudioPricingTypes({ modelType: ModelTypeEnum.tts, validTypes: ['characters', 'tokens'] });

/** 校验系统 LLM 的有限旧上限均已回填 K Tokens 字段。 */
export const validateMigratedTierMaxInputTokens = async (): Promise<
  SystemMigrationFailedRecord[]
> => {
  const persistedModels = await getAIModelCollection()
    .find(llmTierScopeFilter, { projection: { _id: 1, 'pricing.tiers': 1 } })
    .sort({ _id: 1 })
    .toArray();
  const validationFailures: SystemMigrationFailedRecord[] = [];

  for (const model of persistedModels) {
    const id = String(model._id);
    const rawTiers = model.pricing?.tiers;
    try {
      MigratedTierListSchema.parse(rawTiers);
    } catch {
      validationFailures.push({
        stageKey: 'validation',
        data: { id },
        reason: {
          message: 'Invalid LLM pricing tiers; repair before retrying'
        }
      });
    }
  }

  return validationFailures;
};
