import { GET, POST, PUT } from '@/web/common/api/request';
import { assertResponseObject, normalizeListResponse } from '@/web/common/api/readBoundary';
import { normalizeSourceMember } from '@/web/support/user/team/readBoundary';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { normalizeHttpToolNodesReadBoundary } from '../httpToolReadBoundary';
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
): Promise<GetLatestAppVersionResponseType> => {
  const version = assertResponseObject(
    await GET<GetLatestAppVersionResponseType>({ url: '/core/app/version/latest', params: data }),
    'app latest version'
  );
  if (!Array.isArray(version.nodes)) {
    return version;
  }
  return {
    ...version,
    nodes: normalizeHttpToolNodesReadBoundary(version.nodes)
  };
};

export const postPublishApp = async (
  appId: PublishAppQueryType['appId'],
  data: PublishAppBodyType
): Promise<PublishAppResponseType> => {
  const res = await POST<PublishAppResponseType>({
    url: `/core/app/version/publish?appId=${appId}`,
    data
  });
  if (!isPlainRecord(res) || !isPlainRecord(res.workflow) || !Array.isArray(res.workflow.nodes)) {
    return res;
  }
  return {
    ...res,
    workflow: {
      ...res.workflow,
      nodes: normalizeHttpToolNodesReadBoundary(res.workflow.nodes)
    }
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
): Promise<GetAppVersionDetailResponseType> => {
  const detail = assertResponseObject(
    await GET<GetAppVersionDetailResponseType>({
      url: `/core/app/version/detail?versionId=${versionId}&appId=${appId}`
    }),
    'app version detail'
  );
  if (!Array.isArray(detail.nodes)) {
    return detail;
  }
  return {
    ...detail,
    nodes: normalizeHttpToolNodesReadBoundary(detail.nodes)
  };
};

export const updateAppVersion = (data: UpdateAppVersionBodyType) =>
  PUT<UpdateAppVersionResponseType>({ url: `/core/app/version/update`, data });
