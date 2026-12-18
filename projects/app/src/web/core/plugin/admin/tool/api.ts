import { GET, PUT, POST, DELETE } from '@/web/common/api/request';
import { assertResponseObject, normalizeArrayResponse } from '@/web/common/api/readBoundary';
import { SystemToolSystemSecretStatusReadSchema } from '@fastgpt/global/core/app/tool/systemTool/type/base';
import type {
  GetAdminSystemToolsQueryType,
  GetAdminSystemToolsResponseType,
  UpdateToolOrderBodyType,
  UpdateSystemToolBodyType,
  UpdateWorkflowToolBodyType,
  GetAdminSystemToolDetailQueryType,
  GetAdminSystemToolDetailResponseType,
  GetAdminSystemToolVersionsQueryType,
  GetAdminSystemToolVersionsResponseType,
  GetAllSystemAppsBodyType,
  GetAllSystemAppTypeToolsResponse,
  CreateAppToolBodyType,
  UpdateToolRuntimeConfigBodyType,
  ResetToolRuntimeConfigBodyType,
  GetToolRuntimeConfigQueryType,
  GetToolRuntimeConfigResponseType
} from '@fastgpt/global/openapi/core/plugin/admin/tool/api';
import type {
  CreatePluginToolTagBody,
  UpdatePluginToolTagBody,
  DeletePluginToolTagQuery,
  UpdatePluginToolTagOrderBody
} from '@fastgpt/global/openapi/core/plugin/admin/tool/tag/api';

const normalizeAdminSystemToolSecretStatus = <T extends { systemSecretStatus?: unknown }>(
  item: T,
  label: string
): T => {
  const validItem = assertResponseObject(item, label);
  return {
    ...validItem,
    systemSecretStatus: SystemToolSystemSecretStatusReadSchema.parse(validItem.systemSecretStatus)
  };
};

export const getAdminSystemTools = async (
  data: GetAdminSystemToolsQueryType
): Promise<GetAdminSystemToolsResponseType> =>
  normalizeArrayResponse(
    await GET<GetAdminSystemToolsResponseType>({
      url: '/core/plugin/admin/tool/list',
      params: data
    }),
    (item) => normalizeAdminSystemToolSecretStatus(item, 'admin system tool list item')
  );

export const getAdminSystemToolDetail = async (
  data: GetAdminSystemToolDetailQueryType
): Promise<GetAdminSystemToolDetailResponseType> =>
  normalizeAdminSystemToolSecretStatus(
    await GET<GetAdminSystemToolDetailResponseType>({
      url: '/core/plugin/admin/tool/detail',
      params: data
    }),
    'admin system tool detail'
  );

export const getAdminSystemToolVersions = (data: GetAdminSystemToolVersionsQueryType) =>
  GET<GetAdminSystemToolVersionsResponseType>({
    url: '/core/plugin/admin/tool/versions',
    params: data
  });

export const putAdminUpdateSystemTool = (data: UpdateSystemToolBodyType) =>
  PUT({ url: '/core/plugin/admin/tool/update', data });

export const putAdminUpdateWorkflowTool = (data: UpdateWorkflowToolBodyType) =>
  PUT({ url: '/core/plugin/admin/tool/app/update', data });

export const putAdminUpdateToolOrder = (data: UpdateToolOrderBodyType) =>
  PUT({ url: '/core/plugin/admin/tool/updateOrder', data });

export const putAdminUpdateToolRuntimeConfig = (data: UpdateToolRuntimeConfigBodyType) =>
  PUT({ url: '/core/plugin/admin/tool/runtimeConfig/update', data });

export const getAdminToolRuntimeConfig = (data: GetToolRuntimeConfigQueryType) =>
  GET<GetToolRuntimeConfigResponseType>({
    url: '/core/plugin/admin/tool/runtimeConfig/detail',
    params: data
  });

export const postAdminResetToolRuntimeConfig = (data: ResetToolRuntimeConfigBodyType) =>
  POST({ url: '/core/plugin/admin/tool/runtimeConfig/reset', data });

/* ===== App type tool ===== */
export const getAdminAllSystemAppTool = (data: GetAllSystemAppsBodyType) =>
  POST<GetAllSystemAppTypeToolsResponse>({ url: '/core/plugin/admin/tool/app/systemApps', data });

export const postAdminCreateAppTypeTool = (data: CreateAppToolBodyType) =>
  POST({ url: '/core/plugin/admin/tool/app/create', data });

/* ===== Tool tag ===== */
export const createPluginToolTag = (data: CreatePluginToolTagBody) =>
  POST<NonNullable<unknown>>({ url: `/core/plugin/admin/tool/tag/create`, data });

export const updatePluginToolTag = (data: UpdatePluginToolTagBody) =>
  PUT<NonNullable<unknown>>({ url: `/core/plugin/admin/tool/tag/update`, data });

export const deletePluginToolTag = (data: DeletePluginToolTagQuery) =>
  DELETE<NonNullable<unknown>>({ url: `/core/plugin/admin/tool/tag/delete`, data });

export const updatePluginToolTagOrder = (data: UpdatePluginToolTagOrderBody) =>
  PUT<NonNullable<unknown>>({ url: `/core/plugin/admin/tool/tag/updateOrder`, data });
