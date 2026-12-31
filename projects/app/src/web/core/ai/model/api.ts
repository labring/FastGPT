import { DELETE, GET, POST, PUT } from '@/web/common/api/request';
import type {
  ModelReference,
  CreateModelBody,
  CreateModelResponse,
  CreateModelsFromTemplatesBody,
  CreateModelsFromTemplatesResponse,
  ImportFromChannelBody,
  ImportFromChannelResponse,
  DeleteModelsBody,
  GetModelTemplatesResponse,
  GetModelDetailResponse,
  GetSystemModelConfigResponse,
  GetTeamModelsResponse,
  PreviewImportFromChannelQuery,
  PreviewImportFromChannelResponse,
  TestModelQuery,
  TestDraftModelBody,
  UpdateModelBody,
  UpdateModelChannelsBody,
  UpdateModelOrderBody,
  UpdateModelStatusBody,
  UpdateDefaultModelsBody,
  UpdateSystemModelsWithJsonBody
} from '@fastgpt/global/openapi/core/ai/model/api';

import type {
  GetModelPresetStatusResponse,
  SyncModelPresetsResponse,
  UploadModelPresetsResponse
} from '@fastgpt/global/openapi/core/ai/model/preset';

import type { ChannelType } from '@fastgpt/global/core/ai/model/scope';
import {
  GetModelIssuesResponseSchema,
  ModelImpactSummaryResponseSchema,
  ModelReferenceSourcesResponseSchema,
  type GetModelIssuesQuery,
  type ModelImpactExistsResponse,
  type ModelImpactQuery,
  type ModelImpactResourcesQuery,
  type ModelImpactResourcesResponse,
  type ReplaceModelReferencesBody,
  type ReplaceModelReferencesResponse,
  type ReplacePersonalModelReferencesBody,
  type ReplacePersonalModelReferencesResponse
} from '@fastgpt/global/openapi/core/ai/model/references';

const coreModelPath = '/core/ai/model';
const referencesPath = `${coreModelPath}/references`;

/* ═══ 1. 模型核心生命周期操作 (/core/ai/model/*) ═══ */

/** 获取模型管理配置（统一支持 system 与 team 作用域） */
export const getModelConfig = <
  T extends GetSystemModelConfigResponse | GetTeamModelsResponse =
    | GetSystemModelConfigResponse
    | GetTeamModelsResponse
>({
  channelType
}: {
  channelType: ChannelType;
}) => GET<T>({ url: `${coreModelPath}/config`, params: { channelType } });

/** 获取模型模板列表，强制显式传递 channelType（成员创建团队模型时也走模板入口） */
export const getModelTemplates = (data: { channelType: ChannelType }) =>
  GET<GetModelTemplatesResponse>({ url: `${coreModelPath}/templates`, params: data });

/** 预览渠道上游模型和模板匹配结果。 */
export const getImportPreviewFromChannel = (data: PreviewImportFromChannelQuery) =>
  GET<PreviewImportFromChannelResponse>({
    url: coreModelPath + '/previewImportFromChannel',
    params: data
  });

/** Apply selected channel import operations and return one result per operation. */
export const postImportModelsFromChannel = (data: ImportFromChannelBody) =>
  POST<ImportFromChannelResponse>({
    url: coreModelPath + '/importFromChannel',
    data,
    config: { timeout: 0 }
  });

/** 创建模型（系统模型或团队私有模型），强制显式传递 channelType */
export const postCreateModel = (data: CreateModelBody) =>
  POST<CreateModelResponse>({ url: `${coreModelPath}/create`, data });

/** 从模板批量创建模型，强制显式传递 channelType */
export const postModelsFromTemplates = (data: CreateModelsFromTemplatesBody) =>
  POST<CreateModelsFromTemplatesResponse>({ url: `${coreModelPath}/createFromTemplates`, data });

/** 获取模型详情（携带关联渠道状态），强制显式传递 channelType */
export const getModelDetail = (modelId: string, channelType: ChannelType) =>
  GET<GetModelDetailResponse>({
    url: `${coreModelPath}/detail`,
    params: {
      modelId,
      channelType
    }
  });

/** 更新模型配置，强制显式传递 channelType */
export const putUpdateModel = (data: UpdateModelBody) =>
  PUT({ url: `${coreModelPath}/update`, data });

/** 追加或解除模型与渠道的关联，强制显式传递 channelType */
export const postUpdateModelChannels = (data: UpdateModelChannelsBody) =>
  POST({ url: `${coreModelPath}/updateChannels`, data });

/** 批量启停模型，强制显式传递 channelType */
export const putModelsStatus = (data: UpdateModelStatusBody) =>
  PUT({ url: `${coreModelPath}/updateStatus`, data });

/** 保存当前作用域的完整模型顺序，强制显式传递 channelType */
export const putUpdateModelOrder = (data: UpdateModelOrderBody) =>
  PUT({ url: `${coreModelPath}/updateOrder`, data });

/** 单个删除模型，内部统一转为批量格式并通过 Body 发送 */
export const deleteModel = ({ modelId, channelType }: ModelReference) =>
  deleteModels({ modelIds: [modelId], channelType });

/** 批量删除模型，强制显式传递 channelType */
export const deleteModels = (data: DeleteModelsBody) =>
  DELETE({ url: `${coreModelPath}/delete`, data, config: { dataAsBody: true } });

/** 测试模型调用（已安装实例），强制显式传递 channelType */
export const testModel = (data: TestModelQuery) =>
  GET({ url: `${coreModelPath}/test`, params: data });

/** 测试模型调用（草稿预览），强制显式传递 channelType */
export const testDraftModel = (data: TestDraftModelBody) =>
  POST({ url: `${coreModelPath}/test`, data });

export const getModelReferenceSources = () =>
  GET<unknown>({ url: `${referencesPath}/sources` }).then((response) =>
    ModelReferenceSourcesResponseSchema.parse(response)
  );

/** 查询当前成员可替换的资源问题，状态筛选使用站内 API 的逗号分隔格式。 */
export const getModelIssues = ({ statuses, ...params }: GetModelIssuesQuery) =>
  GET<unknown>({
    url: `${referencesPath}/issues`,
    params: { ...params, ...(statuses && { statuses: statuses.join(',') }) }
  }).then((response) => GetModelIssuesResponseSchema.parse(response));

/** 应用发版和知识库索引切换可能超过通用请求超时。 */
export const postReplacePersonalModelReferences = (data: ReplacePersonalModelReferencesBody) =>
  POST<ReplacePersonalModelReferencesResponse>({
    url: `${referencesPath}/replace/personal`,
    data,
    config: { timeout: 0 }
  });

// 显式序列化为逗号分隔，避免 Axios 默认写出 modelIds[]。
export const getModelImpactSummary = ({ modelIds }: ModelImpactQuery) =>
  GET<unknown>({
    url: `${referencesPath}/impact/summary`,
    params: {
      modelIds: modelIds.join(',')
    }
  }).then((response) => ModelImpactSummaryResponseSchema.parse(response));

export const getModelImpactResources = (
  params: ModelImpactResourcesQuery,
  cancelToken?: AbortController
) =>
  GET<ModelImpactResourcesResponse>({
    url: `${referencesPath}/impact/resources`,
    params,
    config: { cancelToken }
  });

export const getModelImpactExists = ({ modelIds }: ModelImpactQuery) =>
  GET<ModelImpactExistsResponse>({
    url: `${referencesPath}/impact/exists`,
    params: {
      modelIds: modelIds.join(',')
    }
  });

/** 团队级同步替换可能超过通用请求的 60 秒超时。 */
export const postReplaceModelReferences = (data: ReplaceModelReferencesBody) =>
  POST<ReplaceModelReferencesResponse>({
    url: `${referencesPath}/replace`,
    data,
    config: {
      timeout: 0
    }
  });

/* ═══ 2. 平台管理员专属配置与备份 (/core/ai/model/*) ═══ */

/** 获取管理员系统模型列表 */
export const getAdminModelConfig = () =>
  getModelConfig<GetSystemModelConfigResponse>({ channelType: 'system' });

/** 导出全量系统模型配置 JSON */
export const getModelConfigJson = () => GET<string>({ url: `${coreModelPath}/getConfigJson` });

/** 导入并替换全量系统模型配置 JSON */
export const putUpdateWithJson = (data: UpdateSystemModelsWithJsonBody) =>
  PUT({ url: `${coreModelPath}/updateWithJson`, data });

/** 更新系统默认模型配置 */
export const putUpdateDefaultModels = (data: UpdateDefaultModelsBody) =>
  PUT({ url: `${coreModelPath}/updateDefault`, data });

/** 获取模型预设同步状态与插件市场可达性 */
export const getModelPresetStatus = () =>
  GET<GetModelPresetStatusResponse>({ url: `${coreModelPath}/preset/status` });

/** 从插件市场增量同步模型预设 */
export const postSyncModelPresets = () =>
  POST<SyncModelPresetsResponse>({
    url: `${coreModelPath}/preset/sync`,
    config: { timeout: 0 }
  });

/** 离线上传模型预设包（.zip / .pkg） */
export const postUploadModelPresets = (formData: FormData) =>
  POST<UploadModelPresetsResponse>({
    url: `${coreModelPath}/preset/upload`,
    data: formData,
    config: { timeout: 0 }
  });
