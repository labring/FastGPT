import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import type { CreateDerivedPublishedAppVersionWriteInput } from '@fastgpt/dal/db/repos/appVersion/repo.type';
import type { AppModelIssue } from '@fastgpt/global/core/ai/model/issue';
import type { DbSession } from '@fastgpt/dal/db/types';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import type { AppEntityType, AppResourcesType } from '@fastgpt/global/core/app/type';

export class PublishedAppVersionConflictError extends Error {}

type ComputeModelIssues = (
  resources: AppResourcesType,
  tx: DbSession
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
}): Promise<Pick<AppEntityType, '_id' | 'name' | 'avatar' | 'type'>> => {
  if (!tx) throw new Error('Publishing an app version requires a MongoDB transaction');

  const normalizedExpectedVersionId = isValidEntityId(expectedVersionId)
    ? normalizeEntityId(expectedVersionId)
    : undefined;
  const appRepo = injectRepo(AppRepoToken);
  const app = await appRepo.findActivePublishedMetaById({ id: appId, teamId, tx });
  if (
    !app ||
    !normalizedExpectedVersionId ||
    app.publishedVersionId !== normalizedExpectedVersionId
  ) {
    throw new PublishedAppVersionConflictError('Published version changed');
  }

  // 在事务快照内重读当前发布版本的最新原始资源快照，避免并发原地清理先提交后被旧基线覆盖复活，也保留可恢复的历史工具项。
  const appVersionRepo = injectRepo(AppVersionRepoToken);
  const currentVersion = await appVersionRepo.findResourcesByIdAndAppId({
    id: normalizedExpectedVersionId,
    appId,
    tx
  });
  if (!currentVersion) {
    throw new PublishedAppVersionConflictError('Published version was removed');
  }
  const resources = updateResources(currentVersion.resources);
  const modelIssues = await computeModelIssues(resources, tx);

  const time = new Date();
  const createdVersionId = await appVersionRepo.createDerivedPublishedVersion({
    data: {
      ...version,
      sourceVersionId: normalizedExpectedVersionId,
      resources,
      appId,
      time
    },
    tx
  });
  if (!createdVersionId) {
    throw new PublishedAppVersionConflictError('Published version was removed');
  }
  const pointerUpdated = await appRepo.casUpdatePublishedVersionPointer({
    teamId,
    appId,
    expectedVersionId: normalizedExpectedVersionId,
    newVersionId: createdVersionId,
    updateTime: time,
    modelIssues,
    tx
  });
  if (!pointerUpdated) throw new PublishedAppVersionConflictError('Published version changed');

  return {
    _id: app._id,
    name: app.name,
    avatar: app.avatar,
    type: app.type
  };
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
  if (!tx) {
    throw new Error('Updating published app version resources requires a MongoDB transaction');
  }

  const normalizedExpectedVersionId = isValidEntityId(expectedVersionId)
    ? normalizeEntityId(expectedVersionId)
    : undefined;
  const appRepo = injectRepo(AppRepoToken);
  const app = await appRepo.findActivePublishedLockById({ id: appId, teamId, tx });
  if (
    !app ||
    !normalizedExpectedVersionId ||
    app.publishedVersionId !== normalizedExpectedVersionId
  ) {
    throw new PublishedAppVersionConflictError('Published version changed');
  }

  const appVersionRepo = injectRepo(AppVersionRepoToken);
  const currentVersion = await appVersionRepo.findResourcesByIdAndAppId({
    id: normalizedExpectedVersionId,
    appId,
    tx
  });
  if (!currentVersion) {
    throw new PublishedAppVersionConflictError('Published version was removed');
  }
  const resources = updateResources(currentVersion.resources);
  const modelIssues = await computeModelIssues(resources, tx);

  // 与并发发布及并发原地清理竞争同一 App 文档写锁，避免快照隔离下覆盖已提交的清理结果或误改归档版本。
  const prevUpdateMs = app.updateTime instanceof Date ? app.updateTime.getTime() : 0;
  const nextUpdateTime = new Date(Math.max(Date.now(), prevUpdateMs + 1));
  const touched = await appRepo.casTouchUpdateTimeForPublishedVersion({
    teamId,
    appId,
    expectedVersionId: normalizedExpectedVersionId,
    nextUpdateTime,
    modelIssues,
    tx
  });
  if (!touched) throw new PublishedAppVersionConflictError('Published version changed');

  const updated = await appVersionRepo.updateResourcesByIdAndAppId({
    id: normalizedExpectedVersionId,
    appId,
    resources,
    tx
  });
  if (!updated) {
    throw new PublishedAppVersionConflictError('Published version was removed');
  }
};
