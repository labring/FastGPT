import type { ReferencedAppsResponse } from '@fastgpt/global/core/app/type';
import { GET, POST } from '@/web/common/api/request';
import { assertResponseObject, normalizeArrayResponse } from '@/web/common/api/readBoundary';
import { normalizeFolderAccessModeItem } from '@/web/common/folder/readBoundary';
import { normalizeSourceMember } from '@/web/support/user/team/readBoundary';
import type {
  CopyAppBodyType,
  CopyAppResponseType,
  GetReferencedAppsQuery,
  TransitionWorkflowBodyType,
  TransitionWorkflowResponseType
} from '@fastgpt/global/openapi/core/app/common/api';
import type {
  CreateAppFolderBodyType,
  GetAppFolderPathQueryType,
  GetAppFolderPathResponseType
} from '@fastgpt/global/openapi/core/app/folder/api';

/* folder */
export const postCreateAppFolder = (data: CreateAppFolderBodyType) =>
  POST<void>({ url: '/core/app/folder/create', data });

export const getAppFolderPath = async (
  data: GetAppFolderPathQueryType
): Promise<GetAppFolderPathResponseType> => {
  if (!data.sourceId) return [];

  return normalizeArrayResponse(
    await GET<GetAppFolderPathResponseType>({ url: `/core/app/folder/path`, params: data }),
    (item) => normalizeFolderAccessModeItem(item, 'app folder path item')
  );
};

/* detail */
export const postTransition2Workflow = (data: TransitionWorkflowBodyType) =>
  POST<TransitionWorkflowResponseType>({ url: '/core/app/transitionWorkflow', data });

export const postCopyApp = (data: CopyAppBodyType) =>
  POST<CopyAppResponseType>({ url: '/core/app/copy', data });

/* referenced apps */
export const getReferencedApps = async (
  params: GetReferencedAppsQuery,
  cancelToken?: AbortController
): Promise<ReferencedAppsResponse> => {
  const response = assertResponseObject(
    await GET<ReferencedAppsResponse>({
      url: '/core/app/referencedApps',
      params,
      config: { cancelToken }
    }),
    'referenced apps'
  );
  return {
    ...response,
    list: normalizeArrayResponse(response.list, (item) => ({
      ...item,
      ...(item.sourceMember !== undefined
        ? {
            sourceMember: normalizeSourceMember(item.sourceMember, 'referenced app sourceMember')
          }
        : {})
    })),
    hiddenApps: normalizeArrayResponse(response.hiddenApps, (item) => ({
      ...item,
      ...(item.sourceMember !== undefined
        ? {
            sourceMember: normalizeSourceMember(
              item.sourceMember,
              'hidden referenced app sourceMember'
            )
          }
        : {})
    }))
  };
};
