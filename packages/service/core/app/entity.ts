import type { FilterQuery, PipelineStage } from 'mongoose';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import type { CreateDerivedPublishedAppVersionWriteInput } from '@fastgpt/dal/db/repos/appVersion/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import type { AppResourcesType, AppSchemaType } from '@fastgpt/global/core/app/type';
import { AppListSortEnum, appListSortMongoMap } from '@fastgpt/global/core/app/constants';
import type { AppModelIssue } from '@fastgpt/global/core/ai/model/issue';
import type { ClientSession } from '../../common/mongo';
import { bridgeDbSessionToClientSession } from '../../common/mongo/sessionRun';
import { updateMongoModelIssues } from '../../common/mongo/modelIssueUpdate';
import { MongoApp } from './schema';

type AppListQuery = {
  filter: FilterQuery<AppSchemaType>;
  fields: string;
  sort?: AppListSortEnum;
  pinnedFirst?: boolean;
  offset?: number;
  limit?: number;
};

// SXF 特有功能
const getPinnedListStages = ({
  fields,
  sort,
  offset = 0,
  limit
}: AppListQuery): PipelineStage.FacetPipelineStage[] => [
  {
    $addFields: {
      _pinRank: { $cond: [{ $eq: ['$isPinned', true] }, 1, 0] },
      ...(!sort && {
        _listSortTime: { $cond: [{ $eq: ['$isPinned', true] }, '$pinnedAt', '$updateTime'] }
      })
    }
  },
  {
    $sort: {
      _pinRank: -1,
      ...(sort ? appListSortMongoMap[sort] : { _listSortTime: -1 as const }),
      _id: -1
    }
  },
  ...(offset ? [{ $skip: offset }] : []),
  ...(limit ? [{ $limit: limit }] : []),
  {
    $project: Object.fromEntries(
      fields
        .trim()
        .split(/\s+/)
        .map((field) => [field, 1])
    )
  }
];

/** Reads a legacy array, sorting both pin groups in a single query when requested. */
export const findAppsForList = async (options: AppListQuery) => {
  const { filter, fields, sort, pinnedFirst = false, offset = 0, limit } = options;
  if (!pinnedFirst) {
    return MongoApp.find(filter, fields, {
      limit,
      sort: { ...appListSortMongoMap[sort ?? AppListSortEnum.updateTimeDesc], _id: -1 },
      skip: offset
    }).lean();
  }

  return MongoApp.aggregate<AppSchemaType>([
    { $match: MongoApp.find(filter).cast(MongoApp) },
    ...getPinnedListStages(options)
  ]);
};

/** Reads a page and its total from the same input stream when pin ordering is enabled. */
export const findAppsPage = async (options: AppListQuery & { limit: number }) => {
  if (!options.pinnedFirst) {
    const [list, total] = await Promise.all([
      findAppsForList(options),
      MongoApp.countDocuments(options.filter)
    ]);
    return { list, total };
  }

  const [page] = await MongoApp.aggregate<{
    list: AppSchemaType[];
    count: { total: number }[];
  }>([
    { $match: MongoApp.find(options.filter).cast(MongoApp) },
    {
      $facet: {
        list: getPinnedListStages(options),
        count: [{ $count: 'total' }]
      }
    }
  ]);
  return { list: page?.list ?? [], total: page?.count[0]?.total ?? 0 };
};

export class PublishedAppVersionConflictError extends Error {}

type ComputeModelIssues = (
  resources: AppResourcesType,
  session: ClientSession
) => Promise<AppModelIssue[]>;

/** 在调用方事务内追加正式版本并切换发布指针，指针冲突时回滚新版本；资源快照按事务内最新基线计算。 */
export const createPublishedAppVersionIfCurrent = async ({
  teamId,
  appId,
  expectedVersionId,
  version,
  updateResources,
  computeModelIssues,
  tx
}: {
  teamId: string;
  appId: string;
  expectedVersionId: string;
  version: Pick<
    CreateDerivedPublishedAppVersionWriteInput,
    'tmbId' | 'nodes' | 'chatConfig' | 'versionName'
  >;
  updateResources: (currentResources: AppResourcesType | undefined) => AppResourcesType;
  computeModelIssues: ComputeModelIssues;
  tx: DbSession;
}): Promise<Pick<AppSchemaType, '_id' | 'name' | 'avatar' | 'type'>> => {
  const session = bridgeDbSessionToClientSession(tx);
  if (!session) throw new Error('Publishing an app version requires a MongoDB transaction');

  const expected = { _id: appId, teamId, deleteTime: null, publishedVersionId: expectedVersionId };
  const app = await MongoApp.findOne(expected, { _id: 1, name: 1, avatar: 1, type: 1 })
    .session(session)
    .lean();
  if (!app) throw new PublishedAppVersionConflictError('Published version changed');

  // 在事务快照内重读当前发布版本的最新原始资源快照，避免并发原地清理先提交后被旧基线覆盖复活，也保留可恢复的历史工具项。
  const appVersionRepo = injectRepo(AppVersionRepoToken);
  const currentVersion = await appVersionRepo.findResourcesByIdAndAppId({
    id: expectedVersionId,
    appId,
    tx
  });
  if (!currentVersion) {
    throw new PublishedAppVersionConflictError('Published version was removed');
  }
  const resources = updateResources(currentVersion.resources);
  const modelIssues = await computeModelIssues(resources, session);

  const time = new Date();
  const createdVersionId = await appVersionRepo.createDerivedPublishedVersion({
    data: { ...version, sourceVersionId: expectedVersionId, resources, appId, time },
    tx
  });
  if (!createdVersionId) {
    throw new PublishedAppVersionConflictError('Published version was removed');
  }
  const { modifiedCount } = await updateMongoModelIssues({
    fields: {
      publishedVersionId: createdVersionId,
      updateTime: time,
      'pluginData.nodeVersion': createdVersionId
    },
    issues: modelIssues,
    write: (update) => MongoApp.updateOne(expected, update, { session })
  });
  if (modifiedCount !== 1) throw new PublishedAppVersionConflictError('Published version changed');
  return app;
};

/** 在调用方事务内校验并竞争当前发布指针后，基于最新快照原地应用资源差量（用于清理脏快照，不新增版本）。 */
export const updatePublishedAppVersionResourcesIfCurrent = async ({
  teamId,
  appId,
  expectedVersionId,
  updateResources,
  computeModelIssues,
  tx
}: {
  teamId: string;
  appId: string;
  expectedVersionId: string;
  updateResources: (currentResources: AppResourcesType | undefined) => AppResourcesType;
  computeModelIssues: ComputeModelIssues;
  tx: DbSession;
}): Promise<void> => {
  const session = bridgeDbSessionToClientSession(tx);
  if (!session) {
    throw new Error('Updating published app version resources requires a MongoDB transaction');
  }

  const expected = { _id: appId, teamId, deleteTime: null, publishedVersionId: expectedVersionId };
  const app = await MongoApp.findOne(expected, { _id: 1, updateTime: 1 }).session(session).lean();
  if (!app) throw new PublishedAppVersionConflictError('Published version changed');

  const appVersionRepo = injectRepo(AppVersionRepoToken);
  const currentVersion = await appVersionRepo.findResourcesByIdAndAppId({
    id: expectedVersionId,
    appId,
    tx
  });
  if (!currentVersion) {
    throw new PublishedAppVersionConflictError('Published version was removed');
  }
  const resources = updateResources(currentVersion.resources);
  const modelIssues = await computeModelIssues(resources, session);

  // 与并发发布和原地清理竞争同一 App 文档写锁，并使后台扫描能识别快照更新。
  const prevUpdateMs = app.updateTime instanceof Date ? app.updateTime.getTime() : 0;
  const nextUpdateTime = new Date(Math.max(Date.now(), prevUpdateMs + 1));
  const { modifiedCount } = await updateMongoModelIssues({
    fields: { updateTime: nextUpdateTime },
    issues: modelIssues,
    write: (update) => MongoApp.updateOne(expected, update, { session })
  });
  if (modifiedCount !== 1) throw new PublishedAppVersionConflictError('Published version changed');

  const updated = await appVersionRepo.updateResourcesByIdAndAppId({
    id: expectedVersionId,
    appId,
    resources,
    tx
  });
  if (!updated) {
    throw new PublishedAppVersionConflictError('Published version was removed');
  }
};
