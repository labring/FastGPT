import type {
  AppResourcesType,
  AppResourceType,
  AppSchemaType
} from '@fastgpt/global/core/app/type';
import type { AppVersionSchemaType } from '@fastgpt/global/core/app/version/type';
import { connectionMongo, Types } from '../../common/mongo';
import { MongoApp } from './schema';
import { MongoAppVersion } from './version/schema';
import { buildAppResourceMongoQuery } from './resource/utils';
import { AppTypeEnum, AppTypeList, ToolTypeList } from '@fastgpt/global/core/app/constants';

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

const publishedAppScope = (teamId: string) => ({
  teamId,
  deleteTime: null,
  publishedVersionId: { $exists: true, $ne: null }
});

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

type PublishedVersionModelResourceQuery = { versionIds: string[]; modelIds?: string[] };

const findPublishedVersionModelResourceQuery = ({
  versionIds,
  modelIds
}: PublishedVersionModelResourceQuery) => {
  const resourceQuery = modelIds
    ? buildAppResourceMongoQuery({ type: 'model', ids: modelIds })
    : { resources: { $elemMatch: { type: 'model' } } };
  const query = MongoAppVersion.find(
    { _id: { $in: versionIds }, ...resourceQuery },
    { _id: 1, resources: 1 }
  );
  // 候选查询覆盖历史大写实体 ID，调用方仍按规范化 ID 精确匹配。
  return modelIds ? query.collation({ locale: 'en', strength: 2 }) : query;
};

/** 批量读取发布版本的模型资源快照。 */
export const findPublishedVersionModelResources = async (
  params: PublishedVersionModelResourceQuery
): Promise<Map<string, AppResourcesType | undefined>> => {
  if (params.versionIds.length === 0) return new Map();
  const versions = await findPublishedVersionModelResourceQuery(params).lean();
  return new Map(versions.map(({ _id, resources }) => [String(_id), resources]));
};

/** 流式读取模型资源快照，供存在性检查命中后短路。 */
export async function* iteratePublishedVersionModelResources(
  params: PublishedVersionModelResourceQuery
): AsyncGenerator<{ versionId: string; resources: AppResourcesType | undefined }> {
  const cursor = findPublishedVersionModelResourceQuery(params).lean().cursor();
  try {
    for await (const { _id, resources } of cursor) yield { versionId: String(_id), resources };
  } finally {
    await cursor.close();
  }
}

/** 已按团队发布指针和资源快照筛过的版本，只补读判断模型槽位需要的字段。 */
export const findPublishedVersionModelInputs = async (
  versionId: string
): Promise<Pick<AppVersionSchemaType, 'nodes' | 'chatConfig'> | null> =>
  MongoAppVersion.findOne({ _id: versionId }, { nodes: 1, chatConfig: 1 }).lean();

type AppVersionLookup = { appId: string; versionId: string };

/** 读取指定应用版本的资源快照，供发布冲突后的重新匹配使用。 */
export const findAppVersionResources = async ({
  appId,
  versionId
}: AppVersionLookup): Promise<AppResourcesType | undefined> => {
  const version = await MongoAppVersion.findOne(
    { _id: versionId, appId },
    { _id: 1, resources: 1 }
  ).lean();
  return version?.resources;
};

/** 读取已命中资源快照的版本工作流，保留存储结构以便局部改写。 */
export const findAppVersionWorkflow = async ({
  appId,
  versionId
}: AppVersionLookup): Promise<Pick<
  AppVersionSchemaType,
  'nodes' | 'edges' | 'chatConfig' | 'referenceSnapshots'
> | null> =>
  MongoAppVersion.findOne(
    { _id: versionId, appId },
    { nodes: 1, edges: 1, chatConfig: 1, referenceSnapshots: 1 }
  ).lean();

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
  const resourceQueries = Array.from(resourceIdsByType).flatMap(([type, resourceIds]) => {
    const ids = Array.from(resourceIds);
    return ids.length > 0 ? [buildAppResourceMongoQuery({ type, ids })] : [];
  });
  if (resourceQueries.length === 0) return [];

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

  const matchedVersions = await MongoAppVersion.find(
    {
      _id: { $in: versionIds },
      $or: resourceQueries
    },
    { _id: 1, resources: 1 }
  ).lean();
  if (matchedVersions.length === 0) return [];

  const resourcesByVersionId = new Map<string, PublishedAppResource[]>(
    matchedVersions.map((version) => [
      String(version._id),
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
