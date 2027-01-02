import type { AIModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { sortModelOrderItems } from '@fastgpt/global/core/ai/model/order';
import {
  GetModelDetailResponseSchema,
  GetSystemModelConfigResponseSchema,
  GetTeamModelsResponseSchema,
  type GetModelDetailResponse,
  type GetSystemModelConfigResponse,
  type GetTeamModelsResponse
} from '@fastgpt/global/openapi/core/ai/model/api';
import { getSystemModelHandle, getTeamModelHandle } from './catalog/service';
import {
  getMemberChannelSummaryItems,
  getSystemChannelSummaryItems,
  groupChannelSummariesByModel
} from './channel/summary';
import { getModelProviderMetadata } from './provider/controller';
import { ensureFreshModelProviders } from './provider/version';
import { desensitizeModel } from './transform';

/** 聚合管理员视角系统模型、渠道、Provider 与默认模型配置。 */
export const getSystemModelConfigService = async (): Promise<GetSystemModelConfigResponse> => {
  await ensureFreshModelProviders();
  const channelItems = await getSystemChannelSummaryItems();
  const channelsByModel = groupChannelSummariesByModel(channelItems);
  const modelHandle = await getSystemModelHandle();
  const metadata = getModelProviderMetadata();

  return GetSystemModelConfigResponseSchema.parse({
    models: sortModelOrderItems(modelHandle.getSystemModels()).map((model) => ({
      ...desensitizeModel(model),
      channels: channelsByModel.get(model.model) ?? []
    })),
    channels: channelItems.map((channel) => channel.summary),
    providers: metadata.providers,
    defaultModelIds: modelHandle.configuredDefaultModelIds
  });
};

/** 聚合成员视角团队私有模型及其关联渠道。 */
export const getTeamModelListService = async ({
  tmbId,
  teamId
}: {
  tmbId: string;
  teamId: string;
}): Promise<GetTeamModelsResponse> => {
  await ensureFreshModelProviders();
  const channelItems = await getMemberChannelSummaryItems(tmbId);
  const channelsByModel = groupChannelSummariesByModel(channelItems);
  const metadata = getModelProviderMetadata();
  const handle = await getTeamModelHandle({ teamId });
  const teamModels = sortModelOrderItems(handle.getTeamModels(tmbId));

  return GetTeamModelsResponseSchema.parse({
    models: teamModels.map((item) => ({
      ...desensitizeModel(item),
      channels: channelsByModel.get(item.model) ?? []
    })),
    channels: channelItems.map((channel) => channel.summary),
    providers: metadata.providers
  });
};

/**
 * 聚合单个模型的完整参数与所在桶内的渠道关联关系。
 * ownerTmbId 为空表示系统模型桶；一次返回完整数据，避免编辑弹窗依赖列表快照或再次查询渠道。
 */
export const getModelDetailService = async ({
  model,
  ownerTmbId
}: {
  model: AIModelDataType;
  ownerTmbId?: string;
}): Promise<GetModelDetailResponse> => {
  const channelItems = ownerTmbId
    ? await getMemberChannelSummaryItems(ownerTmbId)
    : await getSystemChannelSummaryItems();

  return GetModelDetailResponseSchema.parse({
    model,
    channels: channelItems.map((channel) => ({
      ...channel.summary,
      isAssociated: channel.models.includes(model.model)
    }))
  });
};
