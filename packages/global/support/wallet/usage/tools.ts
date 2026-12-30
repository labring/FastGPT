import type { ModelCallUsage, ChatNodeUsageType } from '../bill/type';
/* bill common  */
import { PRICE_SCALE } from '../constants';
import {
  isUsageSummary,
  MULTIPLE_USAGE_MODELS,
  UsageSourceEnum,
  UsageItemTypeEnum as Item
} from './constants';
import { AuthUserTypeEnum } from '../../permission/constant';
import { PublishChannelEnum } from '../../outLink/constant';

/**
 * dataset price / PRICE_SCALE = real price
 */
export const formatStorePrice2Read = (val = 0, multiple = 1) => {
  return Number(((val / PRICE_SCALE) * multiple).toFixed(10));
};

/** 上游计量只接受非负安全整数，保留显式的 0。 */
export const getTokenCount = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/** 已返回的缓存数量（含 0）和未提供数量在账单中分别展示。 */
export const getUsedCacheTokens = (tokens?: number) =>
  tokens !== undefined && tokens >= 0 && Number.isFinite(tokens) ? tokens : undefined;

/** 节点响应仍只显示实际命中的缓存。 */
export const pickUsedCacheTokens = ({
  cacheReadTokens,
  cacheCreationTokens
}: {
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}) => {
  const usedCacheReadTokens = getUsedCacheTokens(cacheReadTokens);
  const usedCacheCreationTokens = getUsedCacheTokens(cacheCreationTokens);

  return {
    ...(usedCacheReadTokens ? { cacheReadTokens: usedCacheReadTokens } : {}),
    ...(usedCacheCreationTokens ? { cacheCreationTokens: usedCacheCreationTokens } : {})
  };
};

export const getUsageSourceByAuthType = ({
  shareId,
  authType
}: {
  shareId?: string;
  authType?: `${AuthUserTypeEnum}`;
}) => {
  if (shareId) return UsageSourceEnum.shareLink;
  if (authType === AuthUserTypeEnum.apikey) return UsageSourceEnum.api;
  return UsageSourceEnum.fastgpt;
};

/** 将发布渠道映射为计费来源，企微 Webhook 与长连接共用现有企微账单分类。 */
export const getUsageSourceByPublishChannel = (publishchannel: PublishChannelEnum) => {
  switch (publishchannel) {
    case PublishChannelEnum.share:
      return UsageSourceEnum.share;
    case PublishChannelEnum.iframe:
      return UsageSourceEnum.shareLink;
    case PublishChannelEnum.apikey:
      return UsageSourceEnum.api;
    case PublishChannelEnum.mcp:
      return UsageSourceEnum.mcpPublish;
    case PublishChannelEnum.feishu:
      return UsageSourceEnum.feishu;
    case PublishChannelEnum.wecom:
    case PublishChannelEnum.wecomWebsocket:
      return UsageSourceEnum.wecom;
    case PublishChannelEnum.wechat:
      return UsageSourceEnum.wechat;
    case PublishChannelEnum.officialAccount:
      return UsageSourceEnum.official_account;
    case PublishChannelEnum.dingtalk:
      return UsageSourceEnum.dingtalk;
    default:
      return UsageSourceEnum.fastgpt;
  }
};

/** 单次调用优先采用返回的总量，双向模型不能用缺失的一侧补零。 */
export const usageTokens = ({
  inputTokens,
  outputTokens,
  totalTokens,
  itemType
}: ModelCallUsage & { itemType?: number }) => {
  if (totalTokens !== undefined) return totalTokens;
  if (isUsageSummary(itemType)) return;
  if (inputTokens === undefined) return;
  if (outputTokens !== undefined) return inputTokens + outputTokens;
  if (
    itemType === Item.embedding ||
    itemType === Item.queryExtensionEmbedding ||
    itemType === Item.training_vector ||
    itemType === Item.rerank
  )
    return inputTokens;
};

/** 全部缺失保留缺省，明确返回零则参与累加。 */
export const sumUsageTokens = (items: Parameters<typeof usageTokens>[0][]) =>
  items.reduce<number | undefined>((sum, item) => {
    const tokens = usageTokens(item);
    return tokens === undefined ? sum : (sum ?? 0) + tokens;
  }, undefined);

/** 续写沿用整次请求的阶梯价格，最后一行承接总积分，避免重新计价。 */
export const modelCallCharges = (
  usage: ModelCallUsage & { calls?: ModelCallUsage[] },
  totalPoints: number
) => {
  const { inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheCreationTokens } = usage;
  const calls = usage.calls?.length
    ? usage.calls
    : [{ inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheCreationTokens }];
  return calls.map((call, index) => ({
    ...call,
    totalPoints: index === calls.length - 1 ? totalPoints : 0
  }));
};

export const expandUsageCalls = (item: ChatNodeUsageType): ChatNodeUsageType[] => {
  if (!item.calls?.length) return [item];
  const { moduleName, itemType, modelId, toolId, datasetId } = item;
  return item.calls.map((call) => ({ moduleName, itemType, modelId, toolId, datasetId, ...call }));
};

type SummaryModel = { modelId?: string };

/** 汇总结果只能从无模型变为单模型，再变为多模型。 */
export const mergeUsageModels = (current: SummaryModel, next: SummaryModel): SummaryModel => {
  if (current.modelId && next.modelId && current.modelId !== next.modelId)
    return { modelId: MULTIPLE_USAGE_MODELS };
  const modelId = current.modelId ?? next.modelId;
  return modelId ? { modelId } : {};
};

/** 只合计各次可确认的总量。嵌套汇总不能将不同调用的残缺方向重新相加。 */
export const summarizeUsage = (items: ChatNodeUsageType[]) => {
  let models: SummaryModel = {};
  const totals: ModelCallUsage = {};
  for (const item of items.flatMap(expandUsageCalls)) {
    models = mergeUsageModels(models, item);
    for (const key of [
      'inputTokens',
      'outputTokens',
      'cacheReadTokens',
      'cacheCreationTokens',
      'totalTokens'
    ] as const) {
      const value = key === 'totalTokens' ? usageTokens(item) : item[key];
      if (value !== undefined) totals[key] = (totals[key] ?? 0) + value;
    }
  }
  return { ...totals, ...models };
};
