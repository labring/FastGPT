import { injectRepo } from '@fastgpt/dal/db/container';
import { UsageItemRepoToken } from '@fastgpt/dal/db/repos/usageItem/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { bridgeDbSessionToClientSession } from '../../../../common/mongo/sessionRun';
import { buildTrainingUsageBillIncrement, getTrainingUsageItems } from '../controller';
import { MongoUsage } from '../schema';

/** 文档账单绑定或追加工作时，在同一事务内按阶段和模型补齐预建明细。 */
export const ensureTrainingUsageItems = async (
  input: Parameters<typeof getTrainingUsageItems>[0],
  tx?: DbSession
): Promise<void> => {
  if (!tx) {
    return runInTransaction((tx) => ensureTrainingUsageItems(input, tx), { dialect: 'mongo' });
  }
  const session = bridgeDbSessionToClientSession(tx);
  const teamId = String(input.teamId);
  const usageId = String(input.usageId);
  const usageItemRepo = injectRepo(UsageItemRepoToken);
  const existing = await usageItemRepo.listTrainingKeysByUsageId({ teamId, usageId, tx });
  const missing = getTrainingUsageItems({ ...input, teamId, usageId }).filter(
    ({ itemType, modelId }) => {
      const normalizedModelId = modelId !== undefined ? normalizeEntityId(modelId) : undefined;
      return !existing.some(
        (item) =>
          item.itemType === itemType &&
          (item.modelId !== undefined ? normalizeEntityId(item.modelId) : undefined) ===
            normalizedModelId
      );
    }
  );
  if (missing.length > 0) {
    // 读到缺项后先写父账单；若结算已创建该明细，写冲突会让事务重读。
    const { matchedCount } = await MongoUsage.updateOne(
      { _id: usageId, teamId },
      buildTrainingUsageBillIncrement(0),
      { session, timestamps: false }
    );
    if (!matchedCount) throw new Error('Document training usage no longer exists');
    await usageItemRepo.createMany({ items: missing, tx });
  }
};
