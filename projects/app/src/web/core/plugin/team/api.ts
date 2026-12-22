import { DELETE, GET, POST, PUT } from '@/web/common/api/request';
import { assertResponseObject, normalizeArrayResponse } from '@/web/common/api/readBoundary';
import { SystemToolSystemSecretStatusReadSchema } from '@fastgpt/global/core/app/tool/systemTool/type/base';
import {
  TeamPluginInstallSourceReadSchema,
  TeamPluginRegistrySourceReadSchema
} from '@fastgpt/global/core/plugin/schema/type';
import {
  TeamPluginInstallStatusReadSchema,
  type DeleteTeamToolBodyType,
  type GetTeamSystemPluginListQueryType,
  type GetTeamPluginListResponseType,
  type GetTeamToolDetailQueryType,
  type GetTeamToolDetailResponseType,
  type GetTeamToolVersionsQueryType,
  type GetTeamToolVersionsResponseType
} from '@fastgpt/global/openapi/core/plugin/team/tool/api';
import type {
  ConfirmTeamUploadPkgPluginBodyType,
  InstallTeamPluginFromUrlBodyType,
  InstallTeamPluginFromUrlResponseType,
  UploadTeamPkgPluginResponseType
} from '@fastgpt/global/openapi/core/plugin/team/pkg/api';
import type {
  CreatePluginToolSecretBodyInputType,
  DeletePluginToolSecretQueryType,
  GetPluginToolSecretDetailQueryType,
  GetPluginToolSecretDetailResponseType,
  ListPluginToolSecretsQueryType,
  ListPluginToolSecretsResponseType,
  PluginToolSecretListItemType,
  UpdatePluginToolSecretBodyType
} from '@fastgpt/global/openapi/core/plugin/team/secret/api';

const normalizeTeamSystemPluginListItem = (
  item: GetTeamPluginListResponseType[number]
): GetTeamPluginListResponseType[number] => {
  const validItem = assertResponseObject(item, 'team system plugin list item');
  return {
    ...validItem,
    systemSecretStatus: SystemToolSystemSecretStatusReadSchema.parse(validItem.systemSecretStatus),
    ...(validItem.registrySource !== undefined
      ? { registrySource: TeamPluginRegistrySourceReadSchema.parse(validItem.registrySource) }
      : {}),
    ...(validItem.installSource !== undefined
      ? { installSource: TeamPluginInstallSourceReadSchema.parse(validItem.installSource) }
      : {}),
    ...(validItem.teamInstallStatus !== undefined
      ? {
          teamInstallStatus: TeamPluginInstallStatusReadSchema.parse(validItem.teamInstallStatus)
        }
      : {})
  };
};

export const getTeamSystemPluginList = async (
  data: GetTeamSystemPluginListQueryType
): Promise<GetTeamPluginListResponseType> =>
  normalizeArrayResponse(
    await GET<GetTeamPluginListResponseType>({ url: `/core/plugin/team/tool/list`, params: data }),
    normalizeTeamSystemPluginListItem
  );

/* ===== Tool ===== */
export const getTeamToolDetail = async (
  data: GetTeamToolDetailQueryType
): Promise<GetTeamToolDetailResponseType> => {
  const detail = assertResponseObject(
    await GET<GetTeamToolDetailResponseType>({
      url: `/core/plugin/team/tool/detail`,
      params: data
    }),
    'team tool detail'
  );
  return {
    ...detail,
    systemSecretStatus: SystemToolSystemSecretStatusReadSchema.parse(detail.systemSecretStatus)
  };
};

export const getTeamToolVersions = (data: GetTeamToolVersionsQueryType) =>
  GET<GetTeamToolVersionsResponseType>({ url: `/core/plugin/team/tool/versions`, params: data });

export const deleteTeamPlugin = (data: DeleteTeamToolBodyType) =>
  POST({ url: `/core/plugin/team/tool/delete`, data });

/* ===== Pkg ===== */
export const uploadTeamPkgPlugin = (formData: FormData) =>
  POST<UploadTeamPkgPluginResponseType>({ url: `/core/plugin/team/pkg/upload`, data: formData });

export const confirmTeamPkgPluginUpload = (data: ConfirmTeamUploadPkgPluginBodyType) =>
  POST({ url: `/core/plugin/team/pkg/confirm`, data });

export const installTeamPluginWithUrl = (data: InstallTeamPluginFromUrlBodyType) =>
  POST<InstallTeamPluginFromUrlResponseType>({ url: `/core/plugin/team/pkg/installWithUrl`, data });

/* ===== Secret ===== */
export const getPluginToolSecretList = (data: ListPluginToolSecretsQueryType) =>
  GET<ListPluginToolSecretsResponseType>({ url: `/core/plugin/team/secret/list`, params: data });

export const getPluginToolSecretDetail = (data: GetPluginToolSecretDetailQueryType) =>
  GET<GetPluginToolSecretDetailResponseType>({
    url: `/core/plugin/team/secret/detail`,
    params: data
  });

export const createPluginToolSecret = (data: CreatePluginToolSecretBodyInputType) =>
  POST<PluginToolSecretListItemType>({ url: `/core/plugin/team/secret/create`, data });

export const updatePluginToolSecret = (data: UpdatePluginToolSecretBodyType) =>
  PUT<PluginToolSecretListItemType>({ url: `/core/plugin/team/secret/update`, data });

export const deletePluginToolSecret = (data: DeletePluginToolSecretQueryType) =>
  DELETE({ url: `/core/plugin/team/secret/delete`, data });
