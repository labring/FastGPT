import { injectRepo } from '@fastgpt/dal/db/container';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import {
  type AppVersionResourceMatcher,
  type AppVersionWorkflowDTO
} from '@fastgpt/dal/db/repos/appVersion/repo.type';
import type {
  AppResourcesType,
  AppResourceType,
  AppSchemaType
} from '@fastgpt/global/core/app/type';
import type { AppModelIssue } from '@fastgpt/global/core/ai/model/issue';
import { connectionMongo, Types } from '../../common/mongo';
import { mergeMongoModelIssues } from '../../common/mongo/modelIssueUpdate';
import { MongoApp } from './schema';
import { AppTypeEnum, AppTypeList, ToolTypeList } from '@fastgpt/global/core/app/constants';
import { formatTime2YMDHM } from '@fastgpt/global/common/string/time';

type PublishedAppResource = { type: AppResourceType; id: string };
type MatchedPublishedApp = Pick<
  AppSchemaType,
  | '_id'
  | 'parentId'
  | 'avatar'
  | 'type'
  | 'name'
  | 'intro'
  | 'tmbId'
  | 'updateTime'
  | 'inheritPermission'
  | 'publishedVersionId'
> & {
  publishedResources?: PublishedAppResource[];
};

type PublishedResourceIdsByType = Map<AppResourceType, Set<string>>;
type PublishedResourceGroup = {
  id: string;
  isOwner: boolean;
  resources: PublishedAppResource[];
};

const publishedAppScope = (teamId?: string) => ({
  ...(teamId !== undefined && { teamId }),
  deleteTime: null,
  publishedVersionId: { $exists: true, $ne: null }
});

const publishedModelAppScope = (teamId?: string) => ({
  ...publishedAppScope(teamId),
  type: { $in: [...AppTypeList, AppTypeEnum.workflowTool] }
});

const modelIssueScanProjection = {
  _id: 1,
  teamId: 1,
  publishedVersionId: 1,
  updateTime: 1,
  modelIssues: 1
} as const;

type AppModelIssueScanRow = Pick<
  AppSchemaType,
  '_id' | 'teamId' | 'publishedVersionId' | 'updateTime'
> & { modelIssues?: AppModelIssue[] };

/** 从当前已发布应用按 _id 分页；恢复与升级只选中已有问题且命中模型 ID 的应用。 */
export const findAppModelIssueScanPage = ({
  teamId,
  afterAppId,
  existingModelIds,
  limit
}: {
  teamId?: string;
  afterAppId?: string;
  existingModelIds?: readonly string[];
  limit: number;
}): Promise<AppModelIssueScanRow[]> =>
  MongoApp.find(
    {
      ...publishedModelAppScope(teamId),
      ...(afterAppId && { _id: { $gt: afterAppId } }),
      ...(existingModelIds && {
        'modelIssues.0': { $exists: true },
        'modelIssues.modelId': { $in: existingModelIds }
      })
    },
    modelIssueScanProjection
  )
    .sort({ _id: 1 })
    .limit(limit)
    .lean<AppModelIssueScanRow[]>();

/** 原地资源更新可能保持发布指针，CAS 冲突时读取仍指向同一版本的应用重试。 */
export const findAppModelIssueScanRow = ({
  _id,
  teamId,
  publishedVersionId
}: AppModelIssueScanRow): Promise<AppModelIssueScanRow | null> =>
  MongoApp.findOne(
    { ...publishedModelAppScope(teamId), _id, publishedVersionId },
    modelIssueScanProjection
  ).lean<AppModelIssueScanRow | null>();

/** 只修改本批扫描负责的条目，以发版指针并在新增问题时以资源快照时间约束写入。 */
export const updateAppModelIssuesIfCurrent = async ({
  expected,
  patch,
  matchUpdateTime = false
}: {
  expected: AppModelIssueScanRow;
  patch: {
    handledModelIds: readonly string[];
    issues: readonly AppModelIssue[];
    existingOnly?: boolean;
  };
  matchUpdateTime?: boolean;
}): Promise<boolean> => {
  const { _id, teamId, publishedVersionId, updateTime } = expected;
  if (!publishedVersionId) return false;

  const filter = {
    _id,
    teamId,
    deleteTime: null,
    publishedVersionId,
    ...(matchUpdateTime && {
      updateTime: updateTime === undefined ? { $exists: false } : updateTime
    })
  };
  const { matchedCount } = await mergeMongoModelIssues({
    patch,
    write: (update) => MongoApp.updateOne(filter, update)
  });
  return matchedCount === 1;
};

/** 扫描当前团队未软删 App 的索引键。调用方只使用非空发布指针。 */
export const findTeamPublishedVersionPointerKeys = (teamId: string) => {
  const prefix = { teamId: new Types.ObjectId(teamId), deleteTime: null };
  // 非稀疏索引把缺失的 deleteTime 与 null 写成相同键。用前缀限定范围，避免等值谓词引入 FETCH。
  return MongoApp.find(
    {},
    { _id: 0, publishedVersionId: 1 },
    {
      hint: { teamId: 1, deleteTime: 1, publishedVersionId: 1 },
      min: { ...prefix, publishedVersionId: new connectionMongo.mongo.MinKey() },
      max: { ...prefix, publishedVersionId: new connectionMongo.mongo.MaxKey() }
    }
  ).lean();
};

/** 流式读取当前团队的发布版本 ID，提前结束迭代时关闭游标。 */
export async function* iterateTeamPublishedVersionIds(teamId: string): AsyncGenerator<string> {
  const cursor = findTeamPublishedVersionPointerKeys(teamId).cursor();
  try {
    for await (const { publishedVersionId } of cursor) {
      if (publishedVersionId) yield String(publishedVersionId);
    }
  } finally {
    await cursor.close();
  }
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
  const apps = await MongoApp.find(
    {
      ...publishedAppScope(teamId),
      ...(afterAppId && { _id: { $gt: new Types.ObjectId(afterAppId) } })
    },
    { _id: 1, publishedVersionId: 1 }
  )
    .sort({ _id: 1 })
    .limit(limit)
    .lean();
  return apps.map(({ _id, publishedVersionId }) => ({
    appId: String(_id),
    publishedVersionId: publishedVersionId ? String(publishedVersionId) : undefined
  }));
};

/** 读取指定团队中应用的当前发布指针。 */
export const findPublishedAppVersionId = async ({
  teamId,
  appId
}: {
  teamId: string;
  appId: string;
}) => {
  const app = await MongoApp.findOne(
    { ...publishedAppScope(teamId), _id: appId },
    { _id: 0, publishedVersionId: 1 }
  ).lean();
  return app?.publishedVersionId ? String(app.publishedVersionId) : undefined;
};

/** 补齐当前页应用的展示字段，版本名使用扫描命中时的发布指针。 */
export const findPublishedAppListInfo = async (
  teamId: string,
  page: readonly Pick<AppSchemaType, '_id' | 'publishedVersionId'>[]
) => {
  const [apps, versionNames] = await Promise.all([
    MongoApp.find(
      { ...publishedAppScope(teamId), _id: { $in: page.map(({ _id }) => _id) } },
      { _id: 1, name: 1, avatar: 1 }
    ).lean(),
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
  apps: readonly Pick<AppSchemaType, '_id' | 'publishedVersionId'>[]
): Promise<Map<string, string>> => {
  const versionIdsByApp = new Map(
    apps.flatMap(({ _id, publishedVersionId }) =>
      publishedVersionId ? [[String(_id), String(publishedVersionId)] as const] : []
    )
  );
  if (versionIdsByApp.size === 0) return new Map();

  const versions = await injectRepo(AppVersionRepoToken).findListNamesByIds({
    ids: [...versionIdsByApp.values()]
  });
  return new Map(
    versions.flatMap(({ _id, appId, versionName, time }) => {
      const id = String(appId);
      return versionIdsByApp.get(id) === String(_id)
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
    modelIds: params.modelIds
  });
  return new Map(versions.map(({ _id, resources }) => [_id, resources]));
};

/** 流式读取模型资源快照，供存在性检查命中后短路。 */
export async function* iteratePublishedVersionModelResources(
  params: PublishedVersionModelResourceQuery
): AsyncGenerator<AppResourcesType | undefined> {
  for await (const { resources } of injectRepo(AppVersionRepoToken).iterateModelResourcesByIds({
    ids: params.versionIds,
    modelIds: params.modelIds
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

  const apps = await MongoApp.find(publishedAppScope(teamId), {
    parentId: 1,
    avatar: 1,
    type: 1,
    name: 1,
    intro: 1,
    tmbId: 1,
    updateTime: 1,
    inheritPermission: 1,
    publishedVersionId: 1
  }).lean();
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
  const matched = await findMatchedTeamAppsByPublishedResources({
    teamId,
    resourceIdsByType: new Map([[type, new Set(idList)]])
  });

  const counts = new Map<string, number>();
  matched.forEach((app) => {
    const matchedResourceIds = new Set(
      (app.publishedResources ?? [])
        .filter((resource) => resource.type === type && idList.includes(resource.id))
        .map((resource) => resource.id)
    );
    matchedResourceIds.forEach((resourceId) => {
      counts.set(resourceId, (counts.get(resourceId) ?? 0) + 1);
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
  const getResourceKey = ({ type, id }: PublishedAppResource) => JSON.stringify([type, id]);
  const resourceGroupsByKey = new Map<string, Set<string>>();
  const resourceIdsByType = new Map<AppResourceType, Set<string>>();

  resourceIdsByGroup.forEach((resources, groupId) => {
    resources.forEach((resource) => {
      const resourceKey = getResourceKey(resource);
      const groupIds = resourceGroupsByKey.get(resourceKey) ?? new Set<string>();
      groupIds.add(groupId);
      resourceGroupsByKey.set(resourceKey, groupIds);

      const resourceIds = resourceIdsByType.get(resource.type) ?? new Set<string>();
      resourceIds.add(resource.id);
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
