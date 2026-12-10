import type { ReferencedAppsResponse } from '@fastgpt/global/core/app/type';
import { GET, POST } from '@/web/common/api/request';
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

export const getAppFolderPath = (data: GetAppFolderPathQueryType) => {
  if (!data.sourceId) return Promise.resolve<GetAppFolderPathResponseType>([]);

  return GET<GetAppFolderPathResponseType>({ url: `/core/app/folder/path`, params: data });
};

/* detail */
export const postTransition2Workflow = (data: TransitionWorkflowBodyType) =>
  POST<TransitionWorkflowResponseType>({ url: '/core/app/transitionWorkflow', data });

export const postCopyApp = (data: CopyAppBodyType) =>
  POST<CopyAppResponseType>({ url: '/core/app/copy', data });

/* referenced apps */
export const getReferencedApps = (params: GetReferencedAppsQuery, cancelToken?: AbortController) =>
  GET<ReferencedAppsResponse>({
    url: '/core/app/referencedApps',
    params,
    config: { cancelToken }
  });
