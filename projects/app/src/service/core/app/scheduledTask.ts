import { ZodError, z } from 'zod';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import { ScheduledTaskRepoToken } from '@fastgpt/dal/db/repos/scheduledTask/repo';
import type { ScheduledTaskRecordDTO } from '@fastgpt/dal/db/repos/scheduledTask/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { nextRunAt } from '@fastgpt/global/core/app/scheduledTask/schedule';
import {
  SCHEDULED_TASK_LIMIT,
  ScheduledTaskClientItemSchema,
  type ScheduledTaskClientItemType
} from '@fastgpt/global/core/app/scheduledTask/type';
import {
  validateScheduledTask,
  type ValidationIssue
} from '@fastgpt/global/core/app/scheduledTask/validation';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';

const throwValidationIssues = (issues: ValidationIssue[]): never => {
  throw new ApiRequestInputParseError(
    new ZodError(
      issues.map((issue) => ({
        code: 'custom' as const,
        path: issue.path.split('.'),
        message: issue.message
      }))
    ),
    { inputSource: 'body' }
  );
};

/** 校验启用任务的语义 + cron 可解析性；不合法统一抛 400 入参错误（错误信息命名任务与字段）。 */
export const assertPublishScheduledTasks = (
  tasks: ScheduledTaskClientItemType[],
  now = new Date()
): void => {
  for (const task of tasks) {
    if (!task.enabled) continue;
    const issues = validateScheduledTask(task).map((issue) => ({
      path: `scheduledTasks.${task.id}.${issue.path}`,
      message: `${task.name}: ${issue.message}`
    }));
    // 启用任务必须能算出下次执行时间：时区非法、星期越界、Cron 表达式非法都会得到 null，
    // 这样的任务发布后永远不会被触发，必须在发布阶段拦住。
    if (!nextRunAt(task.rule, { from: now })) {
      issues.push({
        path: `scheduledTasks.${task.id}.rule`,
        message: `${task.name}: 无法按当前规则计算下次执行时间，请检查执行时区与规则配置`
      });
    }
    if (issues.length > 0) throwValidationIssues(issues);
  }
};

/** 保存/发布入参的结构校验：仅校验字段形状（zod）与客户端 ID 唯一性，允许未填完整的任务。 */
export const parseScheduledTasksPayload = (tasks: unknown): ScheduledTaskClientItemType[] => {
  const list = z.array(ScheduledTaskClientItemSchema).max(SCHEDULED_TASK_LIMIT).parse(tasks);
  const ids = new Set<string>();
  for (const task of list) {
    if (ids.has(task.id)) {
      throwValidationIssues([{ path: `scheduledTasks.${task.id}`, message: '定时任务 ID 重复' }]);
    }
    ids.add(task.id);
  }
  return list;
};

/**
 * 新版定时任务是否已对该应用生效：当前已发布版本下存在「已发布」的启用任务行。
 * 未发布的草稿任务行不算生效——未迁移的应用可能只有草稿，旧单定时器仍应继续生效。
 */
export const hasEffectivePublishedScheduledTasks = async ({
  appId,
  publishedVersionId,
  tx
}: {
  appId: string;
  publishedVersionId?: string;
  tx?: DbSession;
}): Promise<boolean> => {
  if (!publishedVersionId) return false;
  const repo = injectRepo(ScheduledTaskRepoToken);
  const rows = await repo.listByAppId({ appId, versionId: String(publishedVersionId), tx });
  return rows.some((row) => row.isPublished);
};

/**
 * 旧的应用级单定时器（scheduleTrigger）与新版任务的交接判定。
 *
 * - `legacyConfigExists`：旧单定时器仍写在应用记录上（尚未被迁移或主动清除）。
 * - `legacyConfigInRequest`：本次提交的 chatConfig 仍带旧单定时器。
 * - `newTaskSystemEffective`：新版任务已接管该应用（已发布版本的启用任务行已发布，
 *   或本次发布带出启用任务行）。
 *
 * 判定：旧单定时器只在「本次提交仍带旧配置、且新版任务尚未接管」时继续生效——未迁移的
 * 纯旧应用保留存量调度，直到迁移把旧配置转成任务行；新版任务一旦接管（或本次发布带出
 * 启用任务），旧单定时器一律清除，已清除的旧配置也不会被 chatConfig 里残留的旧值复活。
 */
export const resolveLegacyTriggerHandover = ({
  isPublish,
  legacyConfigExists,
  legacyConfigInRequest,
  newTaskSystemEffective
}: {
  isPublish: boolean;
  legacyConfigExists: boolean;
  legacyConfigInRequest: boolean;
  newTaskSystemEffective: boolean;
}): { useLegacyTrigger: boolean; clearLegacyTrigger: boolean } => {
  if (!isPublish) return { useLegacyTrigger: false, clearLegacyTrigger: false };

  const useLegacyTrigger = legacyConfigInRequest && !newTaskSystemEffective;
  return {
    useLegacyTrigger,
    clearLegacyTrigger: !useLegacyTrigger && legacyConfigExists
  };
};

/** 行 DTO → 编辑器工作副本任务项（剔除调度与归属字段）。 */
export const scheduledTaskRecordToClientItem = (
  record: ScheduledTaskRecordDTO
): ScheduledTaskClientItemType => ({
  id: record.clientId,
  name: record.name,
  enabled: record.enabled,
  rule: record.rule,
  globalVariables: record.globalVariables,
  presetText: record.presetText,
  files: record.files
});

/** 读取某个版本的任务行并转换为编辑器工作副本任务列表（创建时间升序，保证展示稳定）。 */
export const getScheduledTaskClientItems = async ({
  appId,
  versionId,
  tx
}: {
  appId: string;
  versionId?: string;
  tx?: DbSession;
}): Promise<ScheduledTaskClientItemType[]> => {
  const repo = injectRepo(ScheduledTaskRepoToken);
  const records = await repo.listByAppId({ appId, versionId, tx });
  return records.map(scheduledTaskRecordToClientItem);
};

/**
 * 保存/发布时决定新版本记录的定时任务内容（继承顺序）：
 * (a) 请求体显式携带 `scheduledTasks`（含空数组）→ 使用请求体；
 * (b) 携带 `sourceVersionId` 且该版本存在 → 克隆该版本；该版本没有任务行即「明确空清单」，
 *     不再回退到发布版复活已清空的任务；
 * (c) 缺少来源（没有 sourceVersionId，或来源版本已不存在）→ 克隆应用最新「有行」的版本记录
 *     （草稿优先，其次最新发布版本）；
 * (d) 都没有 → 空列表。
 */
export const resolveVersionScheduledTasks = async ({
  appId,
  scheduledTasks,
  sourceVersionId,
  tx
}: {
  appId: string;
  scheduledTasks?: ScheduledTaskClientItemType[];
  sourceVersionId?: string;
  tx: DbSession;
}): Promise<ScheduledTaskClientItemType[]> => {
  const taskRepo = injectRepo(ScheduledTaskRepoToken);

  if (scheduledTasks !== undefined) {
    return scheduledTasks;
  }

  const appVersionRepo = injectRepo(AppVersionRepoToken);

  if (sourceVersionId) {
    // 来源版本存在时，它自己的任务清单就是权威：没有任务行表示该版本已清空任务，
    // 此时不能回退到发布版把已清空的任务复活。
    const sourceVersion = await appVersionRepo.findByIdAndAppId({
      id: sourceVersionId,
      appId,
      tx
    });
    if (sourceVersion) {
      const sourceRows = await taskRepo.listByAppId({ appId, versionId: sourceVersionId, tx });
      return sourceRows.map(scheduledTaskRecordToClientItem);
    }
  }

  // 直接查候选版本（最新版本优先，其次最新发布版本）的任务行：
  // 候选版本只有两个，逐个直查即可判定「该版本有行」，
  // 不再先捞取应用全部有行的版本 ID 再回查，避免随版本数增长的全表扫描。
  const latestVersion = await appVersionRepo.findLatestByAppId({ appId, tx });
  if (latestVersion) {
    const rows = await taskRepo.listByAppId({
      appId,
      versionId: String(latestVersion._id),
      tx
    });
    if (rows.length > 0) return rows.map(scheduledTaskRecordToClientItem);
  }
  const latestPublishedVersion = await appVersionRepo.findLatestPublishedByAppId({ appId, tx });
  if (latestPublishedVersion) {
    const rows = await taskRepo.listByAppId({
      appId,
      versionId: String(latestPublishedVersion._id),
      tx
    });
    if (rows.length > 0) return rows.map(scheduledTaskRecordToClientItem);
  }

  return [];
};
