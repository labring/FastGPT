import { DELETE, GET, POST, PUT } from '@/web/common/api/request';
import type {
  DeleteTeamToolBodyType,
  GetTeamSystemPluginListQueryType,
  GetTeamPluginListResponseType,
  GetTeamToolDetailQueryType,
  GetTeamToolDetailResponseType,
  GetTeamToolVersionsQueryType,
  GetTeamToolVersionsResponseType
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

export const getTeamSystemPluginList = (data: GetTeamSystemPluginListQueryType) =>
  GET<GetTeamPluginListResponseType>({ url: `/core/plugin/team/tool/list`, params: data });

/* ===== Tool ===== */
export const getTeamToolDetail = (data: GetTeamToolDetailQueryType) =>
  GET<GetTeamToolDetailResponseType>({ url: `/core/plugin/team/tool/detail`, params: data });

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
