import { toModelUsageDetails } from './utils';
import { TeamUsageOriginSchema } from '@fastgpt/global/support/wallet/usage/origin';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { getDatasetSearchBilling } from '@fastgpt/service/core/dataset/search/usage';
import type { DatasetSearchUsage } from '@fastgpt/service/core/dataset/search/type';
import { submitNewUsage } from '@fastgpt/service/support/wallet/usage/submit';
import { updateApiKeyUsage } from '@fastgpt/service/support/openapi/tools';

/** 搜索测试和公开检索共用入口。只有账单登记成功才更新 API Key 的用量。 */
export const pushDatasetSearchUsage = async ({
  auth,
  usage: { items, datasetId, datasetName },
  appName
}: {
  auth: { teamId: string; tmbId: string; apikey: string };
  usage: DatasetSearchUsage;
  appName: string;
}) => {
  if (!items.length) return;
  const origin = TeamUsageOriginSchema.parse({
    usageCategory: 'dataset',
    usageScene: 'searchTest',
    sourceChannel: 'internal',
    ...(datasetId
      ? {
          relatedObjectId: datasetId,
          relatedObjectType: 'dataset',
          datasetId,
          relatedObjectName: datasetName
        }
      : {}),
    source: auth.apikey ? UsageSourceEnum.api : UsageSourceEnum.fastgpt
  });
  const { usages } = getDatasetSearchBilling(items);
  const { totalPoints, list } = toModelUsageDetails(usages, { datasetId });
  await submitNewUsage({
    teamId: auth.teamId,
    tmbId: auth.tmbId,
    ...origin,
    appName,
    totalPoints,
    list
  });
  if (auth.apikey) updateApiKeyUsage({ apikey: auth.apikey, totalPoints });
};
