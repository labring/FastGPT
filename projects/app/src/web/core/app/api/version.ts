import { GET, POST, PUT } from '@/web/common/api/request';
import { normalizeListResponse } from '@/web/common/api/readBoundary';
import { normalizeSourceMember } from '@/web/support/user/team/readBoundary';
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

export const getAppLatestVersion = (data: GetLatestAppVersionQueryType) =>
  GET<GetLatestAppVersionResponseType>({ url: '/core/app/version/latest', params: data });

export const postPublishApp = (appId: PublishAppQueryType['appId'], data: PublishAppBodyType) =>
  POST<PublishAppResponseType>({ url: `/core/app/version/publish?appId=${appId}`, data });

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

export const getAppVersionDetail = (
  versionId: GetAppVersionDetailQueryType['versionId'],
  appId: GetAppVersionDetailQueryType['appId']
) =>
  GET<GetAppVersionDetailResponseType>({
    url: `/core/app/version/detail?versionId=${versionId}&appId=${appId}`
  });

export const updateAppVersion = (data: UpdateAppVersionBodyType) =>
  PUT<UpdateAppVersionResponseType>({ url: `/core/app/version/update`, data });
