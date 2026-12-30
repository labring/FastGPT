import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import { ScheduledTaskRepoToken } from '@fastgpt/dal/db/repos/scheduledTask/repo';
import type { ScheduledTaskVersionWriteInput } from '@fastgpt/dal/db/repos/scheduledTask/repo.type';

const getAppsCollection = () => connectionMongo.connection.collection('apps');
const getAppVersionsCollection = () => connectionMongo.connection.collection('app_versions');
const getScheduledTasksCollection = () =>
  connectionMongo.connection.collection('app_scheduled_tasks');

const LEGACY_MIGRATED_TASK_NAME = '定时执行';

export type ScheduledTaskVersionScanItem = {
  appId: string;
  teamId: string;
  hasLegacyTrigger: boolean;
  legacyTrigger?: {
    cronString: string;
    timezone: string;
    defaultPrompt: string;
  };
  publishedVersionId?: string;
};

export const readScheduledTaskVersionBounds = async (): Promise<{
  endId: string | null;
  total: number;
}> => {
  const apps = getAppsCollection();
  const [last, total] = await Promise.all([
    apps
      .find({}, { projection: { _id: 1 } })
      .sort({ _id: -1 })
      .limit(1)
      .toArray(),
    apps.countDocuments()
  ]);
  return { endId: last[0]?._id ? String(last[0]._id) : null, total };
};

export const readScheduledTaskVersionBatchIds = async ({
  endId,
  lastId,
  limit
}: {
  endId: string;
  lastId: string | null;
  limit: number;
}): Promise<ScheduledTaskVersionScanItem[]> => {
  const apps = getAppsCollection();
  const idFilter: Record<string, unknown> = { $lte: new Types.ObjectId(endId) };
  if (lastId) idFilter.$gt = new Types.ObjectId(lastId);
  const docs = await apps
    .find(
      { _id: idFilter },
      {
        projection: {
          _id: 1,
          teamId: 1,
          publishedVersionId: 1,
          scheduledTriggerConfig: 1
        }
      }
    )
    .sort({ _id: 1 })
    .limit(limit)
    .toArray();
  return docs.map((doc) => {
    const legacy = doc.scheduledTriggerConfig;
    const cronString = typeof legacy?.cronString === 'string' ? legacy.cronString.trim() : '';
    return {
      appId: String(doc._id),
      teamId: doc.teamId ? String(doc.teamId) : String(doc._id),
      hasLegacyTrigger: cronString.length > 0,
      legacyTrigger:
        cronString.length > 0
          ? {
              cronString,
              timezone:
                typeof legacy?.timezone === 'string' && legacy.timezone.trim()
                  ? legacy.timezone.trim()
                  : 'Asia/Shanghai',
              defaultPrompt: typeof legacy?.defaultPrompt === 'string' ? legacy.defaultPrompt : ''
            }
          : undefined,
      publishedVersionId: doc.publishedVersionId ? String(doc.publishedVersionId) : undefined
    };
  });
};

const emptyVersionFilter = {
  $or: [{ versionId: { $exists: false } }, { versionId: { $in: [null, ''] } }]
};

/** 任务行（DTO 或原始文档）→ 版本写入契约（无客户端 ID 的历史行回退行主键）。 */
const toVersionWriteInput = (row: Record<string, unknown>): ScheduledTaskVersionWriteInput => ({
  id: typeof row.clientId === 'string' && row.clientId ? row.clientId : String(row._id),
  name: typeof row.name === 'string' ? row.name : '',
  enabled: row.enabled === true,
  rule: row.rule as ScheduledTaskVersionWriteInput['rule'],
  globalVariables: Array.isArray(row.globalVariables)
    ? (row.globalVariables as ScheduledTaskVersionWriteInput['globalVariables'])
    : [],
  presetText: typeof row.presetText === 'string' ? row.presetText : '',
  files: Array.isArray(row.files) ? (row.files as ScheduledTaskVersionWriteInput['files']) : []
});

/**
 * 单个应用批处理（幂等，可重复执行）：
 * 1. 旧 `apps.scheduledTriggerConfig` 单定时器 → 已发布版本（无发布指针时回退最新版本记录）下的任务行并清空旧字段；
 * 2. 无 `versionId` 的存量任务行 → 复制到最新版本记录与已发布版本（各自保留该版本现有行）后删除原行；
 * 3. 应用存在已发布版本时按发布语义标记任务行（其余版本退回未发布），并停用不再触发的启用行
 *    （once 已过期 / interval 已结束的启用任务无法给出 `nextRunAt`，停用以保证校验收敛）。
 * 应用没有任何版本记录时不做迁移（行与旧字段原样保留，校验豁免）。
 */
export const processScheduledTaskVersionBatch = async ({
  apps
}: {
  apps: ScheduledTaskVersionScanItem[];
}): Promise<{
  backfilledCount: number;
  legacyMigratedCount: number;
  failures: Map<string, string>;
}> => {
  const tasks = getScheduledTasksCollection();
  const taskRepo = injectRepo(ScheduledTaskRepoToken);
  const appVersionRepo = injectRepo(AppVersionRepoToken);
  const failures = new Map<string, string>();
  let backfilledCount = 0;
  let legacyMigratedCount = 0;

  for (const item of apps) {
    try {
      const latestVersion = await appVersionRepo.findLatestByAppId({ appId: item.appId });
      const latestVersionId = latestVersion ? String(latestVersion._id) : undefined;
      const publishedVersionId = item.publishedVersionId;
      const hasVersionRecords = latestVersionId !== undefined;

      // (ii) 旧单定时器 → 版本下的任务行。
      if (item.hasLegacyTrigger && item.legacyTrigger) {
        const targetVersionId = publishedVersionId ?? latestVersionId;
        if (targetVersionId) {
          const rule = {
            type: 'cron' as const,
            timezone: item.legacyTrigger.timezone,
            cronString: item.legacyTrigger.cronString
          };
          const existingRows = await taskRepo.listByAppId({
            appId: item.appId,
            versionId: targetVersionId
          });
          const alreadyMigrated = existingRows.some(
            (row) =>
              row.name === LEGACY_MIGRATED_TASK_NAME &&
              row.rule.type === 'cron' &&
              row.rule.cronString === rule.cronString &&
              row.rule.timezone === rule.timezone &&
              row.presetText === item.legacyTrigger!.defaultPrompt
          );
          if (!alreadyMigrated) {
            const legacyTask: ScheduledTaskVersionWriteInput = {
              id: createEntityId(),
              name: LEGACY_MIGRATED_TASK_NAME,
              enabled: true,
              rule,
              globalVariables: [],
              presetText: item.legacyTrigger.defaultPrompt,
              files: []
            };
            await taskRepo.replaceByVersion({
              appId: item.appId,
              teamId: item.teamId,
              versionId: targetVersionId,
              tasks: [...existingRows.map(toVersionWriteInput), legacyTask]
            });
          }
          await injectRepo(AppRepoToken).clearLegacyScheduledTrigger({ appId: item.appId });
        }
        legacyMigratedCount += 1;
      }

      // (i) 无版本绑定的存量行 → 复制到最新版本记录与已发布版本，然后删除原行。
      const unboundRows = await tasks
        .find({ appId: new Types.ObjectId(item.appId), ...emptyVersionFilter })
        .toArray();
      if (unboundRows.length > 0 && hasVersionRecords) {
        const unboundTasks = unboundRows.map(toVersionWriteInput);
        const targets = [...new Set([publishedVersionId, latestVersionId].filter(Boolean))] as [
          string,
          ...string[]
        ];
        for (const targetVersionId of targets) {
          const rows = await taskRepo.listByAppId({
            appId: item.appId,
            versionId: targetVersionId
          });
          await taskRepo.replaceByVersion({
            appId: item.appId,
            teamId: item.teamId,
            versionId: targetVersionId,
            tasks: [...rows.map(toVersionWriteInput), ...unboundTasks]
          });
        }
        backfilledCount += unboundTasks.length * targets.length;
        await tasks.deleteMany({
          appId: new Types.ObjectId(item.appId),
          ...emptyVersionFilter
        });
      }

      // (iii) 发布语义标记 + 停用不再触发的启用行。
      if (publishedVersionId !== undefined) {
        await taskRepo.markVersionPublished({
          appId: item.appId,
          versionId: publishedVersionId,
          now: new Date()
        });
        await tasks.updateMany(
          {
            appId: new Types.ObjectId(item.appId),
            enabled: true,
            isPublished: true,
            nextRunAt: null
          },
          { $set: { enabled: false, updatedAt: new Date() } }
        );
      }
    } catch (error) {
      failures.set(item.appId, error instanceof Error ? error.message : String(error));
    }
  }

  return { backfilledCount, legacyMigratedCount, failures };
};

export const readScheduledTaskVersionValidationBatch = async ({
  endId,
  lastId,
  limit
}: {
  endId: string;
  lastId: string | null;
  limit: number;
}): Promise<{ lastId: string | null; scanned: number; violations: string[] }> => {
  const apps = getAppsCollection();
  const tasks = getScheduledTasksCollection();
  const idFilter: Record<string, unknown> = { $lte: new Types.ObjectId(endId) };
  if (lastId) idFilter.$gt = new Types.ObjectId(lastId);
  const docs = await apps
    .find({ _id: idFilter }, { projection: { _id: 1, publishedVersionId: 1 } })
    .sort({ _id: 1 })
    .limit(limit)
    .toArray();

  const violations: string[] = [];
  let lastScannedId: string | null = null;
  for (const doc of docs) {
    lastScannedId = String(doc._id);
    const appId = String(doc._id);
    const appOid = new Types.ObjectId(appId);

    // 无任何版本记录的历史应用不做迁移，校验豁免。
    const hasVersionRecords =
      (await getAppVersionsCollection().countDocuments({ appId: appOid })) > 0;
    if (!hasVersionRecords) continue;

    // 校验 1：旧单定时器字段应已清空。
    const legacy = await apps.countDocuments({
      _id: appOid,
      'scheduledTriggerConfig.cronString': { $exists: true, $nin: ['', null] }
    });
    if (legacy > 0) {
      violations.push(appId);
      continue;
    }

    // 校验 2：无行缺 versionId；已发布应用的启用发布行均应有 nextRunAt。
    const unbound = await tasks.countDocuments({ appId: appOid, ...emptyVersionFilter });
    if (unbound > 0) {
      violations.push(appId);
      continue;
    }
    if (doc.publishedVersionId) {
      const missingNextRun = await tasks.countDocuments({
        appId: appOid,
        enabled: true,
        isPublished: true,
        nextRunAt: null
      });
      if (missingNextRun > 0) violations.push(appId);
    }
  }

  return { lastId: lastScannedId, scanned: docs.length, violations };
};
