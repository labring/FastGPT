import type { ModelCallUsage } from '@fastgpt/global/support/wallet/bill/type';
import type { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import type { DatasetSearchUsage } from '@fastgpt/service/core/dataset/search/type';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';

export function authType2UsageSource({
  authType,
  shareId,
  source
}: {
  authType?: `${AuthUserTypeEnum}`;
  shareId?: string;
  source?: UsageSourceEnum;
}) {
  if (source) return source;
  if (shareId || authType === AuthUserTypeEnum.outLink) return UsageSourceEnum.shareLink;
  if (authType === AuthUserTypeEnum.apikey) return UsageSourceEnum.api;
  return UsageSourceEnum.fastgpt;
}

export const getUsageTarget = (type: ChatSourceTypeEnum, id: string) =>
  type === ChatSourceTypeEnum.skillEdit ? { skillId: id } : { appId: id };

export type ModelCharge = ModelCallUsage & {
  itemType:
    | UsageItemTypeEnum.chat
    | (typeof UsageItemTypeEnum)[DatasetSearchUsage['items'][number]['phase']];
  modelId: string;
  moduleName: string;
  totalPoints: number;
};

export const toModelUsageDetails = (
  usages: ModelCharge[],
  { datasetId, toolId }: { datasetId?: string; toolId?: string }
) => {
  const target = datasetId
    ? { relatedObjectId: datasetId, relatedObjectType: 'dataset' as const }
    : toolId
      ? { relatedObjectId: toolId, relatedObjectType: 'tool' as const }
      : {};
  return {
    totalPoints: usages.reduce((sum, row) => sum + row.totalPoints, 0),
    list: usages.map(({ totalPoints: amount, ...meter }) => ({ ...meter, ...target, amount }))
  };
};
