import { injectRepo } from '@fastgpt/dal/db/container';
import { UsageRepoToken } from '@fastgpt/dal/db/repos/usage/repo';
import { UsageItemRepoToken } from '@fastgpt/dal/db/repos/usageItem/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { usageTokens } from '@fastgpt/global/support/wallet/usage/tools';

/** 每次模型请求独立记账。主键在事务外生成，事务重试不能重复插入同一次消耗。 */
export const recordChatTitleUsage = async ({
  appId,
  modelId,
  usage
}: {
  appId?: string;
  modelId: string;
  usage?: Parameters<typeof usageTokens>[0] & {
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
  };
}) => {
  if (!usage) return;
  const totalTokens = usageTokens(usage);
  if (totalTokens === undefined) return;
  const usageId = createEntityId();
  const time = new Date();
  const { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens } = usage;
  await runInTransaction(
    async (tx) => {
      await injectRepo(UsageRepoToken).createMany({
        tx,
        items: [
          {
            _id: usageId,
            time,
            appId,
            usageCategory: 'platform',
            usageSubcategory: 'chatTitle',
            totalPoints: 0,
            totalTokens
          }
        ]
      });
      await injectRepo(UsageItemRepoToken).createMany({
        tx,
        items: [
          {
            _id: usageId,
            usageId,
            time,
            name: 'chatTitle',
            amount: 0,
            modelId,
            itemType: UsageItemTypeEnum.chatTitle,
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheCreationTokens,
            totalTokens:
              inputTokens === undefined && outputTokens === undefined ? totalTokens : undefined
          }
        ]
      });
    },
    { repos: [UsageRepoToken, UsageItemRepoToken] }
  );
};
