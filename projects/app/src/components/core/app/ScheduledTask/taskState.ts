import type { ScheduledTaskClientItemType } from '@fastgpt/global/core/app/scheduledTask/type';

/**
 * 定时任务弹窗的列表状态语义（与渲染层解耦，便于单测）：
 *
 * - 已确认列表（tasks）：只有显式动作（保存 / 开关 / 删除）才会改动并回传父级；
 * - 未提交编辑（pendingEdits）：按任务 id 隔离，只存在于弹窗内，「取消」或关闭弹窗即丢弃。
 *
 * 关键约束：切换任务或操作其它任务时，某个任务的未提交编辑不得被夹带进提交内容。
 */
export type ScheduledTaskWorkingItem = Omit<ScheduledTaskClientItemType, 'id'> & { id?: string };

export type ScheduledTaskPendingEdits<T extends ScheduledTaskWorkingItem> = Record<string, T>;

/** 列表展示态：已确认列表叠加各任务的未提交编辑。 */
export const mergePendingTaskEdits = <T extends ScheduledTaskWorkingItem>({
  tasks,
  pendingEdits
}: {
  tasks: T[];
  pendingEdits: ScheduledTaskPendingEdits<T>;
}): T[] => tasks.map((task) => (task.id ? (pendingEdits[task.id] ?? task) : task));

/** 读取任务当前的编辑版本（未提交编辑优先于已确认版本）。 */
export const resolveEditingTask = <T extends ScheduledTaskWorkingItem>({
  task,
  pendingEdits
}: {
  task?: T | null;
  pendingEdits: ScheduledTaskPendingEdits<T>;
}): T | null => {
  if (!task) return null;
  return (task.id ? pendingEdits[task.id] : undefined) ?? task;
};

/**
 * 开关切换的结果：
 * - 目标任务没有未提交编辑 → 直接提交（committed = true），提交内容来自已确认列表（只改这一处）；
 * - 目标任务有未提交编辑 → 只更新编辑缓冲，本次不提交任何内容（committed = false）。
 *
 * 两种情况都不会把其它任务的未提交编辑带进已确认列表。
 */
export const resolveEnabledToggle = <T extends ScheduledTaskWorkingItem>({
  tasks,
  pendingEdits,
  taskId,
  enabled
}: {
  tasks: T[];
  pendingEdits: ScheduledTaskPendingEdits<T>;
  taskId: string;
  enabled: boolean;
}): { tasks: T[]; pendingEdits: ScheduledTaskPendingEdits<T>; committed: boolean } => {
  const target = pendingEdits[taskId] ?? tasks.find((task) => task.id === taskId);
  if (!target) return { tasks, pendingEdits, committed: false };

  const updated = { ...target, enabled };

  if (pendingEdits[taskId]) {
    return {
      tasks,
      pendingEdits: { ...pendingEdits, [taskId]: updated },
      committed: false
    };
  }

  return {
    tasks: tasks.map((task) => (task.id === taskId ? updated : task)),
    pendingEdits,
    committed: true
  };
};

/** 保存：只把当前任务的编辑写回已确认列表，其它任务保持已确认版本。 */
export const resolveSavedTasks = <T extends ScheduledTaskWorkingItem>({
  tasks,
  taskId,
  editing
}: {
  tasks: T[];
  taskId: string;
  editing: T;
}): T[] => tasks.map((task) => (task.id === taskId ? editing : task));

/** 丢弃某个任务的未提交编辑（取消 / 保存后 / 删除后）。 */
export const discardPendingTaskEdit = <T extends ScheduledTaskWorkingItem>({
  pendingEdits,
  taskId
}: {
  pendingEdits: ScheduledTaskPendingEdits<T>;
  taskId: string;
}): ScheduledTaskPendingEdits<T> => {
  if (!pendingEdits[taskId]) return pendingEdits;

  const next = { ...pendingEdits };
  delete next[taskId];
  return next;
};
