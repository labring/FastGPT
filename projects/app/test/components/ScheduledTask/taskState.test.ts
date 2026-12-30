import { describe, expect, it } from 'vitest';
import {
  discardPendingTaskEdit,
  mergePendingTaskEdits,
  resolveEditingTask,
  resolveEnabledToggle,
  resolveSavedTasks,
  type ScheduledTaskWorkingItem
} from '@/components/core/app/ScheduledTask/taskState';

const createTask = (
  id: string,
  overrides: Partial<ScheduledTaskWorkingItem> = {}
): ScheduledTaskWorkingItem => ({
  id,
  name: `任务 ${id}`,
  enabled: true,
  rule: { type: 'daily', timezone: 'Asia/Shanghai', time: '08:00' },
  globalVariables: [],
  presetText: '',
  files: [],
  ...overrides
});

describe('scheduled task modal task state', () => {
  it('lists the confirmed tasks merged with each task pending edit', () => {
    const tasks = [createTask('a'), createTask('b')];
    const pendingEdits = { a: createTask('a', { name: 'A 的未提交改名' }) };

    const merged = mergePendingTaskEdits({ tasks, pendingEdits });

    expect(merged.map((task) => task.name)).toEqual(['A 的未提交改名', '任务 b']);
  });

  it('reads the editing version from the pending edit first', () => {
    const confirmed = createTask('a', { name: 'A' });
    const pending = createTask('a', { name: 'A 的未提交改名' });

    expect(resolveEditingTask({ task: confirmed, pendingEdits: { a: pending } })).toEqual(pending);
    expect(resolveEditingTask({ task: confirmed, pendingEdits: {} })).toEqual(confirmed);
    expect(resolveEditingTask({ task: null, pendingEdits: {} })).toBeNull();
  });

  it('commits only the toggled task when it has no pending edit', () => {
    const tasks = [createTask('a'), createTask('b', { enabled: true })];
    const pendingEdits = { a: createTask('a', { name: 'A 的未提交改名' }) };

    const result = resolveEnabledToggle({
      tasks,
      pendingEdits,
      taskId: 'b',
      enabled: false
    });

    // 只提交 B 的开关变化，A 的未提交编辑不得进入已确认列表。
    expect(result.committed).toBe(true);
    expect(result.tasks).toEqual([createTask('a'), createTask('b', { enabled: false })]);
    expect(result.pendingEdits).toEqual(pendingEdits);
  });

  it('keeps the toggle in the pending edit when the task is being edited', () => {
    const tasks = [createTask('a'), createTask('b')];
    const pendingEdits = { b: createTask('b', { name: 'B 的未提交改名' }) };

    const result = resolveEnabledToggle({
      tasks,
      pendingEdits,
      taskId: 'b',
      enabled: false
    });

    // 有未提交编辑时不提交任何内容，只更新编辑缓冲。
    expect(result.committed).toBe(false);
    expect(result.tasks).toBe(tasks);
    expect(result.pendingEdits.b).toEqual(
      createTask('b', { name: 'B 的未提交改名', enabled: false })
    );
  });

  it('saves only the edited task and keeps the other tasks at their confirmed version', () => {
    const tasks = [createTask('a'), createTask('b')];
    const editing = createTask('a', { name: 'A 改过的名字' });

    const saved = resolveSavedTasks({ tasks, taskId: 'a', editing });

    expect(saved).toEqual([editing, createTask('b')]);
  });

  it('discards a single pending edit and keeps the others', () => {
    const pendingEdits = {
      a: createTask('a', { name: 'A 的未提交改名' }),
      b: createTask('b', { name: 'B 的未提交改名' })
    };

    const afterDiscard = discardPendingTaskEdit({ pendingEdits, taskId: 'a' });

    expect(afterDiscard.a).toBeUndefined();
    expect(afterDiscard.b?.name).toBe('B 的未提交改名');
  });
});
