import { resolveRepoInstance } from '@fastgpt/dal/db/container';
import { DbTransactionConflictError } from '@fastgpt/dal/db/errors';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import { ScheduledTaskRepoToken } from '@fastgpt/dal/db/repos/scheduledTask/repo';
import type {
  ScheduledTaskRecordDTO,
  ScheduledTaskVersionWriteInput
} from '@fastgpt/dal/db/repos/scheduledTask/repo.type';
import { getSharedMongoConnection } from '@fastgpt/dal/db/mongo/runtime';
import { unwrapMongoSession } from '@fastgpt/dal/db/mongo/session';
import { getDbRuntime } from '@fastgpt/dal/db/runtime';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { isEqual } from 'lodash-es';
import { Types } from 'mongoose';

const getAppsCollection = () => getSharedMongoConnection().connection.collection('apps');
const getAppVersionsCollection = () =>
  getSharedMongoConnection().connection.collection('app_versions');
const getScheduledTasksCollection = () =>
  getSharedMongoConnection().connection.collection('app_scheduled_tasks');

/** 旧单定时器迁移后的任务名（与历史实现保持一致，便于人工核对迁移结果）。 */
const LEGACY_MIGRATED_TASK_NAME = '定时执行';

/** 旧单定时器迁移后的确定性 clientId：同一应用重复执行不会追加第二条任务行。 */
const legacyTriggerClientId = (appId: string) => 'legacy-trigger:' + appId;

/** 未绑定历史行的确定性 clientId：带命名空间，避免与用户创建的 clientId 冲突。 */
const legacyRowClientId = (rowId: string) => 'legacy-row:' + rowId;

const emptyVersionFilter = {
  $or: [{ versionId: { $exists: false } }, { versionId: { $in: [null, ''] } }]
};

type LegacyTrigger = {
  cronString: string;
  timezone: string;
  defaultPrompt: string;
};

const parseLegacyTrigger = (config: unknown): LegacyTrigger | undefined => {
  const legacy = config as
    | { cronString?: unknown; timezone?: unknown; defaultPrompt?: unknown }
    | undefined;
  const cronString = typeof legacy?.cronString === 'string' ? legacy.cronString.trim() : '';
  if (cronString.length === 0) return undefined;
  return {
    cronString,
    timezone:
      typeof legacy?.timezone === 'string' && legacy.timezone.trim().length > 0
        ? legacy.timezone.trim()
        : 'Asia/Shanghai',
    defaultPrompt: typeof legacy?.defaultPrompt === 'string' ? legacy.defaultPrompt : ''
  };
};

export type ScheduledTaskVersionAppOutcome = {
  appId: string;
  /** 旧单定时器是否已迁移为版本任务行。 */
  legacyMigrated: boolean;
  /** 复制到目标版本的未绑定行数（按目标版本累计）。 */
  backfilled: number;
  /** 是否改写了任务行。 */
  rowsRewritten: boolean;
  /** 是否因缺少版本记录而豁免迁移。 */
  skipped: boolean;
};

/** 扫描上界：固定本轮处理的最高应用主键，保证断点续跑时范围稳定。 */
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

/**
 * 按 `_id` 升序读取一批应用主键。
 * 迁移所需的应用字段全部在事务内重读，扫描阶段只取主键，避免快照过期与无谓搬运。
 */
export const readScheduledTaskVersionBatchIds = async ({
  endId,
  lastId,
  limit
}: {
  endId: string;
  lastId: string | null;
  limit: number;
}): Promise<string[]> => {
  const apps = getAppsCollection();
  const idFilter: Record<string, unknown> = { $lte: new Types.ObjectId(endId) };
  if (lastId) idFilter.$gt = new Types.ObjectId(lastId);
  const docs = await apps
    .find({ _id: idFilter }, { projection: { _id: 1 } })
    .sort({ _id: 1 })
    .limit(limit)
    .toArray();
  return docs.map((doc) => String(doc._id));
};

const toVersionWriteInput = (
  row: Record<string, unknown>,
  clientId: string
): ScheduledTaskVersionWriteInput => ({
  id: clientId,
  name: typeof row.name === 'string' ? row.name : '',
  enabled: row.enabled === true,
  rule: row.rule as ScheduledTaskVersionWriteInput['rule'],
  globalVariables: Array.isArray(row.globalVariables)
    ? (row.globalVariables as ScheduledTaskVersionWriteInput['globalVariables'])
    : [],
  presetText: typeof row.presetText === 'string' ? row.presetText : '',
  files: Array.isArray(row.files) ? (row.files as ScheduledTaskVersionWriteInput['files']) : []
});

const existingToWriteInput = (row: ScheduledTaskRecordDTO): ScheduledTaskVersionWriteInput => ({
  id: row.clientId,
  name: row.name,
  enabled: row.enabled,
  rule: row.rule,
  globalVariables: row.globalVariables,
  presetText: row.presetText,
  files: row.files
});

/** 目标版本的任务集合是否已与期望一致：一致则跳过写入，保留行主键与调度时间。 */
const isSameTaskSet = (
  existing: ScheduledTaskRecordDTO[],
  desired: ScheduledTaskVersionWriteInput[]
): boolean => {
  if (existing.length !== desired.length) return false;
  const existingByClientId = new Map(existing.map((row) => [row.clientId, row]));
  return desired.every((task) => {
    const row = existingByClientId.get(task.id);
    if (row === undefined) return false;
    return (
      row.name === task.name &&
      row.enabled === task.enabled &&
      isEqual(row.rule, task.rule) &&
      isEqual(row.globalVariables, task.globalVariables) &&
      row.presetText === task.presetText &&
      isEqual(row.files, task.files)
    );
  });
};

const buildLegacyTask = ({
  appId,
  trigger
}: {
  appId: string;
  trigger: LegacyTrigger;
}): ScheduledTaskVersionWriteInput => ({
  id: legacyTriggerClientId(appId),
  name: LEGACY_MIGRATED_TASK_NAME,
  enabled: true,
  rule: { type: 'cron', timezone: trigger.timezone, cronString: trigger.cronString },
  globalVariables: [],
  presetText: trigger.defaultPrompt,
  files: []
});

/** 旧单定时器是否已存在于目标版本：同时兼容历史实现按内容写入的行。 */
const hasLegacyTask = (
  rows: ScheduledTaskRecordDTO[],
  task: ScheduledTaskVersionWriteInput
): boolean =>
  rows.some((row) => {
    if (row.clientId === task.id) return true;
    if (row.rule.type !== 'cron' || task.rule.type !== 'cron') return false;
    return (
      row.name === task.name &&
      row.enabled === task.enabled &&
      row.rule.cronString === task.rule.cronString &&
      row.rule.timezone === task.rule.timezone &&
      row.presetText === task.presetText
    );
  });

/** 未绑定历史行是否已复制到目标版本：同时兼容历史实现按行主键写入的 clientId。 */
const hasUnboundRow = (rows: ScheduledTaskRecordDTO[], rowId: string): boolean =>
  rows.some((row) => row.clientId === legacyRowClientId(rowId) || row.clientId === rowId);

/**
 * 单个应用的迁移（按应用一个事务）：
 * 1. 事务内重读应用与版本记录，并核对发布指针指向的版本是否真实存在；
 * 2. 旧 `apps.scheduledTriggerConfig` 单定时器 → 已发布版本（无发布指针时回退最新版本记录）下的任务行，
 *    并在同事务内清空旧字段；
 * 3. 无 `versionId` 的存量任务行 → 按稳定 clientId 幂等合并到最新版本记录与已发布版本，再删除原行；
 * 4. 按发布语义标记任务行（其余版本退回未发布），并停用不再触发的启用行。
 * 切换生效版与清理旧字段在同一个事务内提交：任一步失败都不会留下半成品，
 * 重跑时按 clientId 幂等合并，不会出现同一 clientId 的重复行。
 * 应用没有任何版本记录时不做迁移（行与旧字段原样保留，校验豁免）。
 */
export const migrateScheduledTaskVersionApp = async ({
  appId
}: {
  appId: string;
}): Promise<ScheduledTaskVersionAppOutcome> =>
  runInTransaction(
    async (tx) => {
      const session = unwrapMongoSession(tx);
      const mongoRuntime = getDbRuntime('mongo');
      const taskRepo = resolveRepoInstance(ScheduledTaskRepoToken, mongoRuntime);
      const appVersionRepo = resolveRepoInstance(AppVersionRepoToken, mongoRuntime);
      const appRepo = resolveRepoInstance(AppRepoToken, mongoRuntime);
      const apps = getAppsCollection();
      const tasks = getScheduledTasksCollection();

      const appOid = new Types.ObjectId(appId);
      // 事务内重读应用：发布指针与旧单定时器以事务快照为准，绝不使用扫描阶段的旧值。
      const appDoc = await apps.findOne(
        { _id: appOid },
        {
          projection: {
            _id: 1,
            teamId: 1,
            publishedVersionId: 1,
            scheduledTriggerConfig: 1
          },
          session
        }
      );
      if (!appDoc) {
        return {
          appId,
          legacyMigrated: false,
          backfilled: 0,
          rowsRewritten: false,
          skipped: true
        };
      }

      const teamId = appDoc.teamId ? String(appDoc.teamId) : appId;
      const legacyTrigger = parseLegacyTrigger(appDoc.scheduledTriggerConfig);
      const publishedVersionId = appDoc.publishedVersionId
        ? String(appDoc.publishedVersionId)
        : undefined;

      // 事务内核对版本记录：发布指针可能指向已删除的版本，核对失败按「无发布版本」处理。
      const publishedVersion =
        publishedVersionId !== undefined
          ? await appVersionRepo.findByIdAndAppId({ id: publishedVersionId, appId, tx })
          : null;
      const effectivePublishedVersionId = publishedVersion ? publishedVersionId : undefined;
      const latestVersion = await appVersionRepo.findLatestByAppId({ appId, tx });
      const latestVersionId = latestVersion ? String(latestVersion._id) : undefined;
      const legacyTargetVersionId = effectivePublishedVersionId ?? latestVersionId;

      // 无任何版本记录的历史应用不做迁移（行与旧字段原样保留，校验豁免）。
      if (legacyTargetVersionId === undefined) {
        return {
          appId,
          legacyMigrated: false,
          backfilled: 0,
          rowsRewritten: false,
          skipped: true
        };
      }

      const targetVersionIds = [
        ...new Set(
          [effectivePublishedVersionId, latestVersionId].filter(
            (versionId): versionId is string => versionId !== undefined
          )
        )
      ];

      const unboundRows = await tasks
        .find({ appId: appOid, ...emptyVersionFilter }, { session })
        .toArray();

      let legacyMigrated = false;
      let backfilled = 0;
      let rowsRewritten = false;

      for (const versionId of targetVersionIds) {
        const existingRows = await taskRepo.listByAppId({ appId, versionId, tx });
        const desired: ScheduledTaskVersionWriteInput[] = existingRows.map(existingToWriteInput);

        // 旧单定时器 → 目标版本的任务行（确定性 clientId，重跑不会追加第二条）。
        if (legacyTrigger && versionId === legacyTargetVersionId) {
          const legacyTask = buildLegacyTask({ appId, trigger: legacyTrigger });
          if (!hasLegacyTask(existingRows, legacyTask)) {
            desired.push(legacyTask);
          }
          legacyMigrated = true;
        }

        // 未绑定历史行 → 按稳定 clientId 幂等合并（已有同 clientId 行则跳过）。
        for (const row of unboundRows) {
          const rowId = String(row._id);
          if (hasUnboundRow(existingRows, rowId)) continue;
          desired.push(toVersionWriteInput(row, legacyRowClientId(rowId)));
          backfilled += 1;
        }

        // 集合已一致则跳过写入：避免无谓改写行主键与调度时间。
        if (!isSameTaskSet(existingRows, desired)) {
          await taskRepo.replaceByVersion({ appId, teamId, versionId, tasks: desired, tx });
          rowsRewritten = true;
        }
      }

      // 旧字段清理与任务行写入同事务提交：失败时旧字段仍在，旧单定时器不会丢。
      if (legacyTrigger) {
        await appRepo.clearLegacyScheduledTrigger({ appId, tx });
      }

      // 已复制的未绑定行在同事务内删除，避免出现「已复制未删除」的中间态。
      if (unboundRows.length > 0) {
        await tasks.deleteMany({ appId: appOid, ...emptyVersionFilter }, { session });
      }

      // 发布语义：只在本次确实改写了任务行时才重新标记。
      // 未改动的应用保持既有 nextRunAt —— markVersionPublished 会按 now 重算，
      // 对间隔规则等于整体平移时间槽，迁移不该改动与本次回填无关的应用。
      // 以事务内核对过的发布指针为准，并发发布由事务冲突重试后重新读取收敛。
      if (effectivePublishedVersionId !== undefined && rowsRewritten) {
        await taskRepo.markVersionPublished({
          appId,
          versionId: effectivePublishedVersionId,
          now: new Date(),
          tx
        });
        // 停用不再触发的启用行（无可用下次执行时间）：保证校验收敛。
        await tasks.updateMany(
          { appId: appOid, enabled: true, isPublished: true, nextRunAt: null },
          { $set: { enabled: false, updatedAt: new Date() } },
          { session }
        );
      }

      // 切换生效版前用「最新已提交状态」复核发布指针。
      // 事务内的快照读看不到事务外已提交的并发发布：Mongo 只在写冲突时中止事务，
      // 同值写还会被优化掉，因此这里用非会话读复核 —— 指针已变说明期间发生过发布，
      // 本次事务必须中止并按新指针重跑，避免用旧指针把新版撤下。
      if (rowsRewritten || legacyTrigger) {
        const latestPublishedVersionId = await apps
          .findOne({ _id: appOid }, { projection: { publishedVersionId: 1 } })
          .then((doc) => (doc?.publishedVersionId ? String(doc.publishedVersionId) : undefined));
        if (latestPublishedVersionId !== publishedVersionId) {
          throw new DbTransactionConflictError(
            undefined,
            'Concurrent publish detected during scheduled task version backfill'
          );
        }
      }

      return { appId, legacyMigrated, backfilled, rowsRewritten, skipped: false };
    },
    { dialect: 'mongo' }
  );

/**
 * 完成校验：按 `_id` 升序独立分批核验旧字段已清空、任务行均完成版本绑定、
 * 已发布应用的启用发布行均有下次执行时间。
 */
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
