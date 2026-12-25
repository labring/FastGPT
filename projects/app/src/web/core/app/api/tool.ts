import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import { splitCombineToolId } from '@fastgpt/global/core/app/tool/utils';
import { GET, POST } from '@/web/common/api/request';
import { normalizeListResponse } from '@/web/common/api/readBoundary';
import {
  normalizeToolSetChildrenResponse,
  normalizeToolSetListItem
} from '@/web/core/app/readBoundary';
import type {
  FlowNodeTemplateType,
  NodeTemplateListItemType
} from '@fastgpt/global/core/workflow/type/node';
import type { PaginationResponseType, PaginationType } from '@fastgpt/global/openapi/api';
import type {
  ListToolSetV2BodyType,
  ListToolSetV2ResponseType
} from '@fastgpt/global/openapi/core/app/toolSet/api';
import type {
  ListAppV2BodyType,
  ListAppV2ResponseType
} from '@fastgpt/global/openapi/core/app/common/api';
import { getAllApps, getAppDetailById, getMyAppsV2 } from '../api';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { FlowNodeTemplateTypeEnum } from '@fastgpt/global/core/workflow/constants';
import type { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  isAgentAppType,
  isAppFolderType,
  isKnownAppType,
  isToolSetAppType,
  type AppTypeRead
} from '@fastgpt/global/core/app/type';
import type {
  ParentIdType,
  ParentTreePathItemType
} from '@fastgpt/global/common/parentFolder/type';
import type {
  GetPreviewNodeQuery,
  GetToolSetChildrenResponseType,
  GetSystemToolTemplatesBodyType,
  GetToolPathQueryType
} from '@fastgpt/global/openapi/core/app/tool/api';

/** 分页字段直接保留二选一联合，避免 Omit 将两种定位字段合并为可同时传入。 */
type TeamAppTemplatesV2Query = PaginationType &
  Omit<Extract<ListAppV2BodyType, { appIds?: never }>, keyof PaginationType | 'type'> & {
    parentType?: AppTypeRead;
    type?: AppTypeEnum[];
  };

/** 团队应用/工具模板列表项：显式携带读边界归一化后的可选 `appType`，供选择器统一禁选跨版本未知类型。 */
export type TeamAppTemplateListItemType = NodeTemplateListItemType & {
  tmbId?: string;
  pluginId?: string;
  showStatus?: boolean;
  version?: string;
  appType?: AppTypeRead;
};

/** 判断模板项是否携带了跨版本未知 `appType`（非团队应用项未声明 `appType` 时返回 false）。 */
export const isUnknownTeamAppTemplate = (
  template: Pick<TeamAppTemplateListItemType, 'appType'>
): boolean => template.appType !== undefined && !isKnownAppType(template.appType);

type AppListItem = ListAppV2ResponseType['list'][number];

const mapAppToTeamTemplate = (app: AppListItem): TeamAppTemplateListItemType => ({
  tmbId: app.tmbId,
  id: app._id,
  pluginId: app._id,
  isFolder: isAppFolderType(app.type) || isToolSetAppType(app.type),
  templateType: FlowNodeTemplateTypeEnum.teamApp,
  flowNodeType: isAgentAppType(app.type)
    ? FlowNodeTypeEnum.appModule
    : isToolSetAppType(app.type)
      ? FlowNodeTypeEnum.toolSet
      : FlowNodeTypeEnum.pluginModule,
  avatar: app.avatar,
  name: app.name,
  intro: app.intro,
  showStatus: false,
  version: app.pluginData?.nodeVersion,
  isTool: isKnownAppType(app.type),
  sourceMember: app.sourceMember,
  appType: app.type
});

/* ============ team plugin ============== */
/** parentType 来自已加载的列表项；普通目录和 Agent 查询直接走 list，不额外探测父资源。 */
export const getTeamAppTemplates = async (data?: {
  parentId?: ParentIdType;
  parentType?: AppTypeRead;
  searchKey?: string;
  type?: AppTypeEnum[];
}) => {
  const { parentType, ...listQuery } = data ?? {};
  // 列表项已经提供 appType；普通目录和 Agent 不再请求接口探测父资源类型。
  if (
    data?.parentId &&
    isToolSetAppType(parentType) &&
    (!data.type || data.type.includes(parentType))
  ) {
    const { type, tools } = normalizeToolSetChildrenResponse(
      await GET<GetToolSetChildrenResponseType>({
        url: '/core/app/tool/getToolSetChildren',
        params: {
          appId: data.parentId,
          searchKey: data.searchKey
        }
      })
    );
    if (isToolSetAppType(type)) {
      return tools.map((item) => ({
        ...item,
        intro: item.description || '',
        flowNodeType: FlowNodeTypeEnum.tool,
        templateType: FlowNodeTemplateTypeEnum.teamApp,
        appType: type,
        isTool: true,
        isFolder: false
      }));
    }
  }
  return getAllApps(data ? listQuery : undefined).then((res) =>
    res.filter((app) => isKnownAppType(app.type)).map(mapAppToTeamTemplate)
  );
};

/** Load one paginated team app template page while preserving toolset child behavior. */
export const getTeamAppTemplatesV2 = async (
  data: TeamAppTemplatesV2Query,
  cancelToken?: AbortController
): Promise<PaginationResponseType<TeamAppTemplateListItemType>> => {
  const { parentId, parentType, searchKey, type, excludeAppId, ...pagination } = data;

  if (parentId) {
    const resolvedParentType =
      parentType ?? (await getAppDetailById(parentId, { cancelToken })).type;
    cancelToken?.signal.throwIfAborted();
    if (isToolSetAppType(resolvedParentType) && (!type || type.includes(resolvedParentType))) {
      return getToolSetListV2({ parentId, searchKey, ...pagination }, cancelToken);
    }
  }

  const response = await getMyAppsV2(
    {
      ...pagination,
      parentId,
      searchKey,
      type,
      excludeAppId
    },
    cancelToken
  );

  return {
    list: response.list.map(mapAppToTeamTemplate),
    total: response.total
  };
};

/** Fetch one paginated page from an MCP or HTTP toolset. */
export const getToolSetListV2 = async (
  data: ListToolSetV2BodyType,
  cancelToken?: AbortController
): Promise<ListToolSetV2ResponseType> =>
  normalizeListResponse(
    await POST<ListToolSetV2ResponseType>({
      url: '/core/app/toolSet/listV2',
      data,
      config: { cancelToken }
    }),
    normalizeToolSetListItem
  );

/* ============ Tool ============== */
export const getAppToolTemplates = (data: GetSystemToolTemplatesBodyType) =>
  POST<NodeTemplateListItemType[]>({ url: '/core/app/tool/getSystemToolTemplates', data });

export const getAppToolPaths = (data: GetToolPathQueryType) => {
  if (!data.sourceId) return Promise.resolve<ParentTreePathItemType[]>([]);
  return GET<ParentTreePathItemType[]>({ url: '/core/app/tool/path', params: data });
};

export const getClientToolPreviewNode = (data: GetPreviewNodeQuery) =>
  GET<FlowNodeTemplateType>({ url: '/core/app/tool/getPreviewNode', params: data });

/**
 * 添加工具时，个人工作流和 Agent 默认跟随最新发布版本；系统工具保留固定最新版本的策略。
 * 显式切换版本和加载已保存配置仍使用 getClientToolPreviewNode，避免覆盖用户的固定版本。
 */
export const getNewToolPreviewNode = async (
  data: Pick<GetPreviewNodeQuery, 'appId' | 'source' | 'lang'>
) => {
  const preview = await getClientToolPreviewNode({ ...data, getLatestVersion: true });

  if (splitCombineToolId(preview.pluginId || data.appId).source !== AppToolSourceEnum.personal) {
    return preview;
  }

  // 预览需要读取最新版本，但新添加的个人工具不能固化该版本号。
  return {
    ...preview,
    version: '',
    versionLabel: undefined,
    isLatestVersion: true
  };
};
