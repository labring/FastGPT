import type { ModelCallUsage } from '@fastgpt/global/support/wallet/bill/type';
import { injectRepo } from '@fastgpt/dal/db/container';
import { UsageRepoToken } from '@fastgpt/dal/db/repos/usage/repo';
import { UsageItemRepoToken } from '@fastgpt/dal/db/repos/usageItem/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { sumUsageTokens, usageTokens } from '@fastgpt/global/support/wallet/usage/tools';

import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { calculateModelPrice } from '@fastgpt/global/core/ai/model/pricing';

/** 标题只用于平台成本分析。调用方提供稳定主键，同一事务重放不能重复登记。 */
export const recordChatTitleUsage = async ({
  usageId,
  model,
  usage
}: {
  usageId: string;
  model: LLMModelDataType;
  usage?: ModelCallUsage & { calls?: ModelCallUsage[] };
}) => {
  if (!usage || !injectRepo(UsageRepoToken).hasPlatformTitle) return;
  const time = new Date();
  const items = (usage.calls?.length ? usage.calls : [usage]).flatMap((call, index) => {
    const totalTokens = usageTokens(call);
    if (
      totalTokens === undefined &&
      call.inputTokens === undefined &&
      call.outputTokens === undefined
    )
      return [];
    const { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens } = call;
    const price = calculateModelPrice({
      config: model,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens
    });
    // 只有总量时无法套用输入/输出单价，保留 Token，积分缺省。
    const amount =
      totalTokens === 0
        ? 0
        : price.matchedTier && inputTokens !== undefined && outputTokens !== undefined
          ? price.totalPoints
          : undefined;
    if (totalTokens === undefined && amount === undefined) return [];
    return [
      {
        _id: index === 0 ? usageId : createEntityId(),
        usageId,
        time,
        name: 'chatTitle',
        amount,
        modelId: model.modelId,
        itemType: UsageItemTypeEnum.chatTitle as const,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheCreationTokens,
        totalTokens
      }
    ];
  });
  if (!items.length) return;
  const totalTokens = sumUsageTokens(items);
  const totalPoints = items.reduce<number | undefined>(
    (sum, item) => (item.amount === undefined ? sum : (sum ?? 0) + item.amount),
    undefined
  );
  const write = () =>
    runInTransaction(
      async (tx) => {
        await injectRepo(UsageRepoToken).createMany({
          tx,
          items: [
            {
              _id: usageId,
              time,
              usageCategory: 'platform',
              usageScene: 'chatTitle',
              sourceChannel: 'internal',
              relatedObjectType: 'platform',
              totalPoints,
              totalTokens
            }
          ]
        });
        await injectRepo(UsageItemRepoToken).createMany({ tx, items });
      },
      { repos: [UsageRepoToken, UsageItemRepoToken] }
    );
  // 只有同一标题事务已经提交才能忽略冲突。未知提交结果使用原 ID 再试一次。
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await write();
    } catch (error) {
      if (await injectRepo(UsageRepoToken).hasPlatformTitle?.({ usageId, useReadReplica: false }))
        return;
      if (attempt === 1) throw error;
    }
  }
};
