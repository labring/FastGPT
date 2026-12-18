import { GET, POST, PUT } from '@/web/common/api/request';
import { assertResponseObject, normalizeListResponse } from '@/web/common/api/readBoundary';
import { normalizeSourceMember } from '@/web/support/user/team/readBoundary';
import { normalizeAppNodesResponse } from '../httpToolReadBoundary';
import type {
  AppVersionListBodyType,
  AppVersionListResponseType,
  GetAppVersionDetailQueryType,
  GetAppVersionDetailResponseType,
  GetLatestAppVersionQueryType,
  GetLatestAppVersionResponseType,
  PublishAppBodyType,
  PublishAppQueryType,
  PublishAppResponseType,
  UpdateAppVersionBodyType,
  UpdateAppVersionResponseType
} from '@fastgpt/global/openapi/core/app/version/api';

export const getAppLatestVersion = async (
  data: GetLatestAppVersionQueryType
): Promise<GetLatestAppVersionResponseType> =>
  normalizeAppNodesResponse(
    await GET<GetLatestAppVersionResponseType>({ url: '/core/app/version/latest', params: data }),
    'app latest version'
  );

export const postPublishApp = async (
  appId: PublishAppQueryType['appId'],
  data: PublishAppBodyType
): Promise<PublishAppResponseType> => {
  const res = await POST<PublishAppResponseType>({
    url: `/core/app/version/publish?appId=${appId}`,
    data
  });
  if (res === undefined || res === null) {
    return res;
  }
  const validRes = assertResponseObject(res, 'publish app');
  if (validRes.workflow === undefined) {
    return validRes;
  }
  return {
    ...validRes,
    workflow: normalizeAppNodesResponse(validRes.workflow, 'publish app workflow')
  };
};

export const getAppVersionList = async (
  data: AppVersionListBodyType
): Promise<AppVersionListResponseType> =>
  normalizeListResponse(
    await POST<AppVersionListResponseType>({ url: '/core/app/version/list', data }),
    (item) => ({
      ...item,
      sourceMember: normalizeSourceMember(item.sourceMember, 'app version sourceMember')
    })
  );

export const getAppVersionDetail = async (
  versionId: GetAppVersionDetailQueryType['versionId'],
  appId: GetAppVersionDetailQueryType['appId']
): Promise<GetAppVersionDetailResponseType> =>
  normalizeAppNodesResponse(
    await GET<GetAppVersionDetailResponseType>({
      url: `/core/app/version/detail?versionId=${versionId}&appId=${appId}`
    }),
    'app version detail'
  );

export const updateAppVersion = (data: UpdateAppVersionBodyType) =>
  PUT<UpdateAppVersionResponseType>({ url: `/core/app/version/update`, data });
