import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import type { AppPublishedLookupSummaryDTO } from '@fastgpt/dal/db/repos/app/repo.type';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import {
  type AppVersionResourceMatcher,
  type AppVersionWorkflowDTO
} from '@fastgpt/dal/db/repos/appVersion/repo.type';
import type {
  AppEntityType,
  AppResourcesType,
  AppResourceType
} from '@fastgpt/global/core/app/type';
import { AppTypeEnum, AppTypeList, ToolTypeList } from '@fastgpt/global/core/app/constants';
import { normalizeEntityId, toUniqueNormalizedIds } from '@fastgpt/global/common/string/entityId';
import { formatTime2YMDHM } from '@fastgpt/global/common/string/time';

type PublishedAppResource = { type: AppResourceType; id: string };
type AppWithPublishedVersion = Pick<AppEntityType, '_id' | 'publishedVersionId'>;
type MatchedPublishedApp = AppPublishedLookupSummaryDTO & {
  publishedResources?: PublishedAppResource[];
};

type PublishedResourceIdsByType = Map<AppResourceType, Set<string>>;
type PublishedResourceGroup = {
  id: string;
  isOwner: boolean;
  resources: PublishedAppResource[];
};

/** 流式读取当前团队的发布版本 ID，提前结束迭代时关闭游标。 */
export async function* iterateTeamPublishedVersionIds(teamId: string): AsyncGenerator<string> {
  yield* injectRepo(AppRepoToken).iterateTeamPublishedVersionIds({ teamId });
}

/** 按稳定的 App ID 读取一页发布指针，供调用方逐页处理。 */
export const findTeamPublishedAppPointerPage = async ({
  teamId,
  afterAppId,
  limit
}: {
  teamId: string;
  afterAppId?: string;
  limit: number;
}) => {
  const apps = await injectRepo(AppRepoToken).findTeamPublishedAppPointerPage({
    teamId,
    afterAppId,
    limit
  });
  return apps.map(({ _id, publishedVersionId }) => ({
    appId: _id,
    publishedVersionId
  }));
};

/** 读取指定团队中应用的当前发布指针。 */
export const findPublishedAppVersionId = async ({
  teamId,
  appId
}: {
  teamId: string;
  appId: string;
}) =>
  injectRepo(AppRepoToken).findActivePublishedVersionId({
    teamId,
    appId
  });

/** 补齐当前页应用的展示字段，版本名使用扫描命中时的发布指针。 */
export const findPublishedAppListInfo = async (
  teamId: string,
  page: readonly AppWithPublishedVersion[]
) => {
  const [apps, versionNames] = await Promise.all([
    injectRepo(AppRepoToken).listPublishedAppsByTeam({ teamId, ids: page.map(({ _id }) => _id) }),
    findPublishedAppVersionNames(page)
  ]);
  return apps.map(({ _id, name, avatar }) => ({
    id: String(_id),
    name,
    avatar: avatar ?? undefined,
    publishedVersionName: versionNames.get(String(_id))
  }));
};

/** 批量读取已鉴权应用指向的发布版本名。历史未命名版本沿用版本历史的时间显示。 */
export const findPublishedAppVersionNames = async (
  apps: readonly AppWithPublishedVersion[]
): Promise<Map<string, string>> => {
  const versionIdsByApp = new Map(
    apps.flatMap(({ _id, publishedVersionId }) =>
      publishedVersionId
        ? [[normalizeEntityId(String(_id)), normalizeEntityId(String(publishedVersionId))] as const]
        : []
    )
  );
  if (versionIdsByApp.size === 0) return new Map();

  const versions = await injectRepo(AppVersionRepoToken).findListNamesByIds({
    ids: [...versionIdsByApp.values()]
  });
  return new Map(
    versions.flatMap(({ _id, appId, versionName, time }) => {
      const id = normalizeEntityId(String(appId));
      return versionIdsByApp.get(id) === normalizeEntityId(String(_id))
        ? [[id, versionName || formatTime2YMDHM(time)]]
        : [];
    })
  );
};

type PublishedVersionModelResourceQuery = { versionIds: string[]; modelIds?: string[] };

/** 批量读取发布版本的模型资源快照。 */
export const findPublishedVersionModelResources = async (
  params: PublishedVersionModelResourceQuery
): Promise<Map<string, AppResourcesType | undefined>> => {
  if (params.versionIds.length === 0) return new Map();
  const versions = await injectRepo(AppVersionRepoToken).findModelResourcesByIds({
    ids: params.versionIds,
    modelIds: params.modelIds ? toUniqueNormalizedIds(params.modelIds) : undefined
  });
  return new Map(versions.map(({ _id, resources }) => [_id, resources]));
};

/** 流式读取模型资源快照，供存在性检查命中后短路。 */
export async function* iteratePublishedVersionModelResources(
  params: PublishedVersionModelResourceQuery
): AsyncGenerator<AppResourcesType | undefined> {
  for await (const { resources } of injectRepo(AppVersionRepoToken).iterateModelResourcesByIds({
    ids: params.versionIds,
    modelIds: params.modelIds ? toUniqueNormalizedIds(params.modelIds) : undefined
  })) {
    yield resources;
  }
}

type AppVersionLookup = { appId: string; versionId: string };

/** 读取指定应用版本的资源快照，供发布冲突后的重新匹配使用。 */
export const findAppVersionResources = async ({
  appId,
  versionId
}: AppVersionLookup): Promise<AppResourcesType | undefined> => {
  const version = await injectRepo(AppVersionRepoToken).findResourcesByIdAndAppId({
    id: versionId,
    appId
  });
  return version?.resources;
};

/** 读取已命中资源快照的版本工作流及原资源基线，保留存储结构以便局部改写与权限收敛。 */
export const findAppVersionWorkflow = async ({
  appId,
  versionId
}: AppVersionLookup): Promise<Pick<
  AppVersionWorkflowDTO,
  'nodes' | 'edges' | 'chatConfig' | 'referenceSnapshots' | 'resources'
> | null> =>
  injectRepo(AppVersionRepoToken).findWorkflowByIdAndAppId({
    id: versionId,
    appId
  });

/** Map an App type to the resource kind persisted in published App resources. */
export const getAppPublishedResourceType = (type: string): 'agent' | 'tool' | undefined => {
  if (type === AppTypeEnum.tool || ToolTypeList.some((toolType) => toolType === type)) {
    return 'tool';
  }
  if (AppTypeList.some((appType) => appType === type)) return 'agent';
  return undefined;
};
/**
 * 查找当前团队发布版本中引用指定资源的 App。
 * 查询条件按资源类型分组；没有有效资源 ID 时不访问 MongoDB。
 */
const findMatchedTeamAppsByPublishedResources = async ({
  teamId,
  resourceIdsByType
}: {
  teamId: string;
  resourceIdsByType: PublishedResourceIdsByType;
}) => {
  const matchers: AppVersionResourceMatcher[] = Array.from(resourceIdsByType).flatMap(
    ([type, resourceIds]) => {
      const ids = Array.from(resourceIds);
      return ids.length > 0 ? [{ type, ids }] : [];
    }
  );
  if (matchers.length === 0) return [];

  const apps = await injectRepo(AppRepoToken).listPublishedAppsByTeam({ teamId });
  if (apps.length === 0) return [];

  const versionIds = Array.from(new Set(apps.map((app) => String(app.publishedVersionId))));
  if (versionIds.length === 0) return [];

  const matchedVersions = await injectRepo(
    AppVersionRepoToken
  ).findResourcesByIdsAndResourceMatchers({
    ids: versionIds,
    matchers
  });
  if (matchedVersions.length === 0) return [];

  const resourcesByVersionId = new Map<string, PublishedAppResource[]>(
    matchedVersions.map((version) => [
      version._id,
      (version.resources ?? []) as PublishedAppResource[]
    ])
  );

  return apps.flatMap((app) => {
    const publishedResources = resourcesByVersionId.get(String(app.publishedVersionId));
    if (!publishedResources) return [];
    return [{ ...app, publishedResources } as MatchedPublishedApp];
  });
};

/**
 * 反查团队内当前正式发布版本引用指定资源的 App，并按资源 ID 统计唯一 App 数量。
 * 只读取 publishedVersionId 指向的版本，草稿和历史版本不参与统计。
 */
export const findTeamAppsByPublishedResource = async ({
  teamId,
  type,
  ids
}: {
  teamId: string;
  type: AppResourceType;
  ids: string | string[];
}) => {
  const idList = Array.isArray(ids) ? ids : [ids];
  // 24-hex 查询 ID 归一后命中持久化小写快照，计数键保留调用方传入的原始 ID 语义。
  const requestedIdsByNormalized = new Map<string, Set<string>>();
  idList.forEach((rawId) => {
    const normalizedId = normalizeEntityId(rawId);
    const requestedIds = requestedIdsByNormalized.get(normalizedId) ?? new Set<string>();
    requestedIds.add(rawId);
    requestedIdsByNormalized.set(normalizedId, requestedIds);
  });

  const matched = await findMatchedTeamAppsByPublishedResources({
    teamId,
    resourceIdsByType: new Map([[type, new Set(requestedIdsByNormalized.keys())]])
  });

  const counts = new Map<string, number>();
  matched.forEach((app) => {
    const matchedNormalizedIds = new Set(
      (app.publishedResources ?? [])
        .filter((resource) => resource.type === type)
        .map((resource) => normalizeEntityId(resource.id))
        .filter((normalizedId) => requestedIdsByNormalized.has(normalizedId))
    );
    matchedNormalizedIds.forEach((normalizedId) => {
      requestedIdsByNormalized.get(normalizedId)?.forEach((requestedId) => {
        counts.set(requestedId, (counts.get(requestedId) ?? 0) + 1);
      });
    });
  });

  const apps = matched.map(({ publishedResources: _publishedResources, ...app }) => app);

  return { apps, counts };
};

/** 按 Owner 资源组的直接资源统计唯一发布 App 数量；空资源组不生成计数，文件夹因此无计数字段。 */
export const countTeamAppsByPublishedResourceGroups = async ({
  teamId,
  resourceGroups
}: {
  teamId: string;
  resourceGroups: PublishedResourceGroup[];
}) => {
  const ownerResourceGroups = resourceGroups.filter(
    ({ isOwner, resources }) => isOwner && resources.length > 0
  );
  const resourceIdsByGroup = new Map<string, PublishedAppResource[]>();

  ownerResourceGroups.forEach(({ id, resources }) => {
    resourceIdsByGroup.set(id, resources);
  });
  const getResourceKey = ({ type, id }: PublishedAppResource) =>
    JSON.stringify([type, normalizeEntityId(id)]);
  const resourceGroupsByKey = new Map<string, Set<string>>();
  const resourceIdsByType = new Map<AppResourceType, Set<string>>();

  resourceIdsByGroup.forEach((resources, groupId) => {
    resources.forEach((resource) => {
      const normalizedId = normalizeEntityId(resource.id);
      const resourceKey = getResourceKey({ type: resource.type, id: normalizedId });
      const groupIds = resourceGroupsByKey.get(resourceKey) ?? new Set<string>();
      groupIds.add(groupId);
      resourceGroupsByKey.set(resourceKey, groupIds);

      const resourceIds = resourceIdsByType.get(resource.type) ?? new Set<string>();
      resourceIds.add(normalizedId);
      resourceIdsByType.set(resource.type, resourceIds);
    });
  });

  const matched = await findMatchedTeamAppsByPublishedResources({ teamId, resourceIdsByType });
  const appIdsByGroup = new Map<string, Set<string>>();
  matched.forEach((app) => {
    const groupsForApp = new Set<string>();
    (app.publishedResources ?? []).forEach((resource) => {
      resourceGroupsByKey
        .get(getResourceKey(resource))
        ?.forEach((groupId) => groupsForApp.add(groupId));
    });
    groupsForApp.forEach((groupId) => {
      const appIds = appIdsByGroup.get(groupId) ?? new Set<string>();
      appIds.add(String(app._id));
      appIdsByGroup.set(groupId, appIds);
    });
  });

  return new Map(
    [...resourceIdsByGroup.keys()].map((groupId) => [
      groupId,
      appIdsByGroup.get(groupId)?.size ?? 0
    ])
  );
};
