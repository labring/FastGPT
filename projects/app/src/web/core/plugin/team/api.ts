import { GET, POST } from '@/web/common/api/request';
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
