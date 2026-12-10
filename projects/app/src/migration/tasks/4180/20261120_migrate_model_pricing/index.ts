import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { IntSchema } from '@fastgpt/global/common/zod';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type { SystemMigrationFailedRecord } from '@fastgpt/global/migration/schema';
import { Types, connectionMongo } from '@fastgpt/service/common/mongo';
import { AIModelCollectionName } from '@fastgpt/service/core/ai/model/constants';
import { z } from 'zod';
import { systemMigrationBatchSize } from '@/migration/constants';
import type { SystemMigrationContext } from '@/migration/registry';
import {
  backfillSTTPricingTypeRecord,
  backfillTTSPricingTypeRecord,
  migrateTierMaxInputTokensInTransaction,
  validateBackfilledSTTPricingTypes,
  validateBackfilledTTSPricingTypes,
  validateMigratedTierMaxInputTokens
} from './service';

const AudioCursorSchema = z.object({
  endId: ObjectIdSchema.nullable(),
  lastId: ObjectIdSchema.nullable(),
  scanned: IntSchema
});

const CheckpointSchema = z.object({
  stt: AudioCursorSchema.optional(),
  sttCompleted: z.boolean().optional(),
  tts: AudioCursorSchema.optional(),
  ttsCompleted: z.boolean().optional(),
  llmMigrated: IntSchema.optional()
});

type ModelPricingCheckpoint = z.infer<typeof CheckpointSchema>;

/**
 * 独立后台模型价格迁移（四阶段）：
 * 1. `stt`：分批断点回填缺少计价类型的 STT 模型为 `duration`；
 * 2. `tts`：分批断点回填缺少计价类型的 TTS 模型为 `characters`；
 * 3. `llmTiers`：单事务回填系统 LLM 的 K Tokens 阶梯上限，已有 K 上限的档位跳过；
 * 4. `validation`：联合校验全库 STT/TTS 计价类型与系统 LLM 阶梯上限。
 */
export const migrateModelPricing = async (context: SystemMigrationContext) => {
  const collection = connectionMongo.connection.collection(AIModelCollectionName);
  let checkpoint: ModelPricingCheckpoint = (await context.getCheckpoint(CheckpointSchema)) ?? {};

  const initialFailures = await context.getFailedRecords();
  const sttFailures = new Map<string, SystemMigrationFailedRecord>();
  const ttsFailures = new Map<string, SystemMigrationFailedRecord>();
  // 保留尚未在本轮重试中重新核验的阶段失败记录（如 llmTiers 或 LLM validation 失败），
  // 避免前置音频阶段上报快照或提前中止时将其静默覆盖。
  let deferredFailures: SystemMigrationFailedRecord[] = [];
  for (const failure of initialFailures) {
    if (
      failure.stageKey === 'stt' ||
      (failure.stageKey === 'validation' && failure.data.modelType === ModelTypeEnum.stt)
    ) {
      sttFailures.set(String(failure.data.id), failure);
    } else if (
      failure.stageKey === 'tts' ||
      (failure.stageKey === 'validation' && failure.data.modelType === ModelTypeEnum.tts)
    ) {
      ttsFailures.set(String(failure.data.id), failure);
    } else {
      deferredFailures.push(failure);
    }
  }
  const getUnresolvedFailures = () => [
    ...sttFailures.values(),
    ...ttsFailures.values(),
    ...deferredFailures
  ];

  /** 分批断点回填 STT / TTS 计价类型，维持跨阶段完整的未解决错误快照。 */
  const runAudioStage = async ({
    stageKey,
    completedKey,
    modelType,
    failures,
    backfillRecord
  }: {
    stageKey: 'stt' | 'tts';
    completedKey: 'sttCompleted' | 'ttsCompleted';
    modelType: ModelTypeEnum.stt | ModelTypeEnum.tts;
    failures: Map<string, SystemMigrationFailedRecord>;
    backfillRecord: (id: string) => Promise<void>;
  }) => {
    const label = modelType.toUpperCase();

    await context.reportProgress({ key: stageKey, status: SystemMigrationStatusEnum.running });

    if (!checkpoint[stageKey]) {
      const last = await collection.findOne(
        { type: modelType },
        { projection: { _id: 1 }, sort: { _id: -1 } }
      );
      checkpoint = {
        ...checkpoint,
        [stageKey]: { endId: last ? String(last._id) : null, lastId: null, scanned: 0 }
      };
      await context.saveCheckpoint(checkpoint);
    }

    /** 错误只记录 ID 和固定原因，不把凭证或原记录写入管理员错误明细。 */
    const processRecord = async (id: string) => {
      await context.assertActive();
      try {
        await backfillRecord(id);
        failures.delete(id);
      } catch {
        context.signal.throwIfAborted();
        failures.set(id, {
          stageKey,
          data: { id },
          reason: {
            message: `Invalid or concurrently modified ${label} pricing; repair before retrying`
          }
        });
      }
    };

    for (const id of [...failures.keys()]) await processRecord(id);
    await context.reportFailedRecords(getUnresolvedFailures());

    if (!checkpoint[completedKey]) {
      let cursor = checkpoint[stageKey]!;
      while (cursor.endId) {
        context.signal.throwIfAborted();
        await context.assertActive();
        const records = await collection
          .find(
            {
              type: modelType,
              _id: {
                $lte: new Types.ObjectId(cursor.endId),
                ...(cursor.lastId ? { $gt: new Types.ObjectId(cursor.lastId) } : {})
              }
            },
            { projection: { _id: 1 } }
          )
          .sort({ _id: 1 })
          .limit(systemMigrationBatchSize)
          .toArray();
        if (!records.length) break;
        for (const record of records) {
          await processRecord(String(record._id));
          if (failures.size >= systemMigrationBatchSize * 10) {
            await context.fail({
              message: `Too many invalid ${label} pricing records`,
              failedRecords: getUnresolvedFailures()
            });
          }
        }
        await context.reportFailedRecords(getUnresolvedFailures());
        cursor = {
          ...cursor,
          lastId: String(records.at(-1)!._id),
          scanned: cursor.scanned + records.length
        };
        checkpoint = { ...checkpoint, [stageKey]: cursor };
        await context.saveCheckpoint(checkpoint);
        await context.reportProgress({
          key: stageKey,
          status: SystemMigrationStatusEnum.running,
          current: cursor.scanned
        });
      }

      if (failures.size) {
        await context.fail({
          message: `Some ${label} pricing records require repair`,
          failedRecords: getUnresolvedFailures()
        });
      }

      checkpoint = { ...checkpoint, [stageKey]: cursor, [completedKey]: true };
      await context.saveCheckpoint(checkpoint);
    } else if (failures.size) {
      await context.fail({
        message: `Some ${label} pricing records require repair`,
        failedRecords: getUnresolvedFailures()
      });
    }

    await context.reportProgress({
      key: stageKey,
      status: SystemMigrationStatusEnum.succeeded,
      current: checkpoint[stageKey]?.scanned ?? 0
    });
  };

  // ==================== 阶段 1：STT 计价类型回填 ====================
  await runAudioStage({
    stageKey: 'stt',
    completedKey: 'sttCompleted',
    modelType: ModelTypeEnum.stt,
    failures: sttFailures,
    backfillRecord: backfillSTTPricingTypeRecord
  });

  // ==================== 阶段 2：TTS 计价类型回填 ====================
  await runAudioStage({
    stageKey: 'tts',
    completedKey: 'ttsCompleted',
    modelType: ModelTypeEnum.tts,
    failures: ttsFailures,
    backfillRecord: backfillTTSPricingTypeRecord
  });

  // ==================== 阶段 3：回填 LLM 阶梯 K Tokens 上限 ====================
  await context.reportProgress({ key: 'llmTiers', status: SystemMigrationStatusEnum.running });
  await context.assertActive();

  // 重试时重扫已提交的 LLM 阶梯，以补齐事务提交后由旧节点写入的记录。
  const llmResult = await migrateTierMaxInputTokensInTransaction({
    signal: context.signal,
    assertActive: context.assertActive
  });
  if (llmResult.failures.length > 0) {
    await context.fail({
      message: 'Some LLM pricing tiers require repair',
      failedRecords: llmResult.failures
    });
  }
  if (deferredFailures.length > 0) {
    deferredFailures = [];
    await context.reportFailedRecords([]);
  }
  checkpoint = {
    ...checkpoint,
    llmMigrated: (checkpoint.llmMigrated ?? 0) + llmResult.migratedCount
  };
  await context.saveCheckpoint(checkpoint);

  await context.assertActive();
  await context.reportProgress({
    key: 'llmTiers',
    status: SystemMigrationStatusEnum.succeeded,
    current: llmResult.scannedCount,
    total: llmResult.scannedCount
  });

  // ==================== 阶段 4：联合校验 ====================
  await context.reportProgress({ key: 'validation', status: SystemMigrationStatusEnum.running });
  await context.assertActive();

  const [sttValidationFailures, ttsValidationFailures, llmValidationFailures] = await Promise.all([
    validateBackfilledSTTPricingTypes(),
    validateBackfilledTTSPricingTypes(),
    validateMigratedTierMaxInputTokens()
  ]);
  const validationFailures = [
    ...sttValidationFailures,
    ...ttsValidationFailures,
    ...llmValidationFailures
  ];

  if (validationFailures.length > 0) {
    await context.fail({
      message: 'Model pricing migration validation failed',
      failedRecords: validationFailures
    });
  }

  await context.reportProgress({ key: 'validation', status: SystemMigrationStatusEnum.succeeded });
  return {
    sttModels: checkpoint.stt?.scanned ?? 0,
    ttsModels: checkpoint.tts?.scanned ?? 0,
    llmModels: checkpoint.llmMigrated ?? 0
  };
};
