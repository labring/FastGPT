import type { ModelCallUsage, ChatNodeUsageType } from '../bill/type';
/* bill common  */
import { PRICE_SCALE } from '../constants';
import { UsageSourceEnum } from './constants';
import { AuthUserTypeEnum } from '../../permission/constant';
import { PublishChannelEnum } from '../../outLink/constant';

/**
 * dataset price / PRICE_SCALE = real price
 */
export const formatStorePrice2Read = (val = 0, multiple = 1) => {
  return Number(((val / PRICE_SCALE) * multiple).toFixed(10));
};

/** 账单只记录实际发生的缓存用量，历史零值也按无用量显示。 */
export const getUsedCacheTokens = (tokens = 0) =>
  tokens > 0 && Number.isFinite(tokens) ? tokens : undefined;

/** 提取正值缓存 Token 字段，省略零值与未定义项，供节点响应构造统一复用。 */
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
    ...(usedCacheReadTokens !== undefined ? { cacheReadTokens: usedCacheReadTokens } : {}),
    ...(usedCacheCreationTokens !== undefined
      ? { cacheCreationTokens: usedCacheCreationTokens }
      : {})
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

/** 有分项时只计已知方向，缓存已包含在输入中。 */
export const usageTokens = ({
  inputTokens,
  outputTokens,
  totalTokens
}: {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}) =>
  inputTokens === undefined && outputTokens === undefined
    ? totalTokens
    : (inputTokens ?? 0) + (outputTokens ?? 0);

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
