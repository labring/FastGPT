import { DELETE, GET, POST, PUT } from '@/web/common/api/request';
import type {
  DeleteTeamToolBodyType,
  GetTeamSystemPluginListQueryType,
  GetTeamPluginListResponseType
} from '@fastgpt/global/openapi/core/plugin/team/tool/api';
import type {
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
  CreatePluginToolSecretBodyType,
  CreatePluginToolSecretResponseType,
  DeletePluginToolSecretQueryType,
  GetPluginToolSecretDetailQueryType,
  GetPluginToolSecretDetailResponseType,
  ListPluginToolSecretsQueryType,
  ListPluginToolSecretsResponseType,
  UpdatePluginToolSecretBodyType,
  UpdatePluginToolSecretResponseType
} from '@fastgpt/global/openapi/core/plugin/team/secret/api';

export const getTeamSystemPluginList = (data: GetTeamSystemPluginListQueryType) =>
  GET<GetTeamPluginListResponseType>(`/core/plugin/team/tool/list`, data);

/* ===== Tool ===== */
export const getTeamToolDetail = (data: GetTeamToolDetailQueryType) =>
  GET<GetTeamToolDetailResponseType>(`/core/plugin/team/tool/detail`, data);

export const getTeamToolVersions = (data: GetTeamToolVersionsQueryType) =>
  GET<GetTeamToolVersionsResponseType>(`/core/plugin/team/tool/versions`, data);

export const deleteTeamPlugin = (data: DeleteTeamToolBodyType) =>
  POST(`/core/plugin/team/tool/delete`, data);

/* ===== Pkg ===== */
export const uploadTeamPkgPlugin = (formData: FormData) =>
  POST<UploadTeamPkgPluginResponseType>(`/core/plugin/team/pkg/upload`, formData);

export const confirmTeamPkgPluginUpload = (data: ConfirmTeamUploadPkgPluginBodyType) =>
  POST(`/core/plugin/team/pkg/confirm`, data);

export const installTeamPluginWithUrl = (data: InstallTeamPluginFromUrlBodyType) =>
  POST<InstallTeamPluginFromUrlResponseType>(`/core/plugin/team/pkg/installWithUrl`, data);

/* ===== Secret ===== */
export const getPluginToolSecretList = (data: ListPluginToolSecretsQueryType) =>
  GET<ListPluginToolSecretsResponseType>(`/core/plugin/team/secret/list`, data);

export const getPluginToolSecretDetail = (data: GetPluginToolSecretDetailQueryType) =>
  GET<GetPluginToolSecretDetailResponseType>(`/core/plugin/team/secret/detail`, data);

export const createPluginToolSecret = (data: CreatePluginToolSecretBodyType) =>
  POST<CreatePluginToolSecretResponseType>(`/core/plugin/team/secret/create`, data);

export const updatePluginToolSecret = (data: UpdatePluginToolSecretBodyType) =>
  PUT<UpdatePluginToolSecretResponseType>(`/core/plugin/team/secret/update`, data);

export const deletePluginToolSecret = (data: DeletePluginToolSecretQueryType) =>
  DELETE(`/core/plugin/team/secret/delete`, data);
