import { describe, expect, it, beforeEach } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ScheduledTaskRepoToken } from '@fastgpt/dal/db/repos/scheduledTask/repo';
import { ScheduledTaskRecordReadSchema } from '@fastgpt/dal/db/repos/scheduledTask/repo.type';
import type { ScheduledTaskVersionWriteInput } from '@fastgpt/dal/db/repos/scheduledTask/repo.type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ScheduledTaskClientItemSchema } from '@fastgpt/global/core/app/scheduledTask/type';
import { createAppVersionDoc, deleteAppVersionDocs } from '@test/utils/appVersionFixture';
import {
  assertPublishScheduledTasks,
  hasEffectivePublishedScheduledTasks,
  parseScheduledTasksPayload,
  resolveLegacyTriggerHandover,
  resolveVersionScheduledTasks
} from '@/service/core/app/scheduledTask';

const makeTask = (overrides: Partial<ScheduledTaskVersionWriteInput> = {}) => ({
  id: createEntityId(),
  name: '每日巡检',
  enabled: true,
  rule: { type: 'daily' as const, timezone: 'UTC', time: '08:00' },
  globalVariables: [],
  presetText: '',
  files: [],
  ...overrides
});

const withTx = <T>(fn: (tx: import('@fastgpt/dal/db/types').DbSession) => Promise<T>) =>
  runInTransaction(fn, { repos: [ScheduledTaskRepoToken] });

describe('resolveVersionScheduledTasks inheritance order', () => {
  const appId = createEntityId();
  const teamId = createEntityId();

  beforeEach(async () => {
    await deleteAppVersionDocs({});
    await injectRepo(ScheduledTaskRepoToken).deleteByAppId({ appId });
  });

  it('(a) uses the body list when present, including an explicit empty list', async () => {
    const bodyTasks = [makeTask()];
    const resolved = await withTx((tx) =>
      resolveVersionScheduledTasks({ appId, scheduledTasks: bodyTasks, tx })
    );
    expect(resolved).toHaveLength(1);
    expect(resolved[0]!.id).toBe(bodyTasks[0]!.id);

    const cleared = await withTx((tx) =>
      resolveVersionScheduledTasks({ appId, scheduledTasks: [], tx })
    );
    expect(cleared).toEqual([]);
  });

  it('(b) clones rows from sourceVersionId when that version has rows', async () => {
    const sourceVersionId = await createAppVersionDoc({
      appId,
      tmbId: createEntityId(),
      time: new Date('2026-01-01T00:00:00.000Z'),
      versionName: 'v1'
    }).then((version) => String(version._id));
    const tasks = [makeTask(), makeTask({ enabled: false, name: '备任务' })];
    await injectRepo(ScheduledTaskRepoToken).replaceByVersion({
      appId,
      teamId,
      versionId: sourceVersionId,
      tasks
    });

    const resolved = await withTx((tx) =>
      resolveVersionScheduledTasks({ appId, sourceVersionId, tx })
    );
    expect(resolved.map((task) => task.id)).toEqual(tasks.map((task) => task.id));
    expect(resolved).toMatchObject([
      { name: '每日巡检', enabled: true },
      { name: '备任务', enabled: false }
    ]);
  });

  it('(b) treats an existing source version without task rows as an explicitly cleared list', async () => {
    // 来源版本存在但没有任务行 = 该版本已清空任务：不得回退到发布版把任务复活。
    const clearedVersionId = await createAppVersionDoc({
      appId,
      tmbId: createEntityId(),
      time: new Date('2026-01-05T00:00:00.000Z'),
      versionName: 'cleared'
    }).then((version) => String(version._id));
    const publishedVersion = await createAppVersionDoc({
      appId,
      tmbId: createEntityId(),
      time: new Date('2026-01-01T00:00:00.000Z'),
      isPublish: true,
      versionName: 'published'
    });
    await injectRepo(ScheduledTaskRepoToken).replaceByVersion({
      appId,
      teamId,
      versionId: String(publishedVersion._id),
      tasks: [makeTask({ name: '发布版任务' })]
    });

    const resolved = await withTx((tx) =>
      resolveVersionScheduledTasks({ appId, sourceVersionId: clearedVersionId, tx })
    );
    expect(resolved).toEqual([]);
  });

  it('(c) falls back to the candidate versions when the source version no longer exists', async () => {
    const publishedVersion = await createAppVersionDoc({
      appId,
      tmbId: createEntityId(),
      time: new Date('2026-01-01T00:00:00.000Z'),
      isPublish: true,
      versionName: 'published'
    });
    const tasks = [makeTask({ name: '发布版任务' })];
    await injectRepo(ScheduledTaskRepoToken).replaceByVersion({
      appId,
      teamId,
      versionId: String(publishedVersion._id),
      tasks
    });

    const resolved = await withTx((tx) =>
      resolveVersionScheduledTasks({ appId, sourceVersionId: createEntityId(), tx })
    );
    expect(resolved.map((task) => task.id)).toEqual(tasks.map((task) => task.id));
  });

  it('(c) clones from the latest version record with rows when body and source are absent', async () => {
    // 旧版本记录带任务行；更新的草稿记录无任务行 → 回退到有行的旧版本。
    const oldVersion = await createAppVersionDoc({
      appId,
      tmbId: createEntityId(),
      time: new Date('2026-01-01T00:00:00.000Z'),
      isPublish: true,
      versionName: 'v1'
    });
    const tasks = [makeTask()];
    await injectRepo(ScheduledTaskRepoToken).replaceByVersion({
      appId,
      teamId,
      versionId: String(oldVersion._id),
      tasks
    });
    await createAppVersionDoc({
      appId,
      tmbId: createEntityId(),
      time: new Date('2026-01-02T00:00:00.000Z'),
      versionName: 'v2'
    });

    const resolved = await withTx((tx) => resolveVersionScheduledTasks({ appId, tx }));
    expect(resolved.map((task) => task.id)).toEqual(tasks.map((task) => task.id));
  });

  it('(c) prefers the latest draft version record when it has rows', async () => {
    const draft = await createAppVersionDoc({
      appId,
      tmbId: createEntityId(),
      time: new Date('2026-01-03T00:00:00.000Z'),
      isAutoSave: true,
      versionName: 'auto'
    });
    const tasks = [makeTask({ name: '草稿任务' })];
    await injectRepo(ScheduledTaskRepoToken).replaceByVersion({
      appId,
      teamId,
      versionId: String(draft._id),
      tasks
    });

    const resolved = await withTx((tx) => resolveVersionScheduledTasks({ appId, tx }));
    expect(resolved).toMatchObject([{ name: '草稿任务' }]);
  });

  it('(d) returns no rows when nothing has data', async () => {
    const resolved = await withTx((tx) => resolveVersionScheduledTasks({ appId, tx }));
    expect(resolved).toEqual([]);
  });
});

describe('publish scheduled task validation', () => {
  it('fails publish when an enabled task is semantically invalid, naming task and field', () => {
    const invalid = ScheduledTaskClientItemSchema.parse({
      ...makeTask({
        name: '缺重复日期任务',
        rule: {
          type: 'weekly' as const,
          timezone: 'UTC',
          time: '08:00',
          weekdays: []
        }
      })
    });
    expect(() => assertPublishScheduledTasks([invalid])).toThrow(
      /缺重复日期任务.*weekdays|weekdays/s
    );
  });

  it('skips semantic validation for disabled tasks and passes valid enabled tasks', () => {
    const disabledInvalid = ScheduledTaskClientItemSchema.parse(
      makeTask({
        enabled: false,
        rule: { type: 'weekly' as const, timezone: 'UTC', time: '08:00', weekdays: [] }
      })
    );
    expect(() => assertPublishScheduledTasks([disabledInvalid])).not.toThrow();

    const valid = ScheduledTaskClientItemSchema.parse(makeTask());
    expect(() => assertPublishScheduledTasks([valid])).not.toThrow();
  });

  it('rejects duplicate client ids and more than 20 tasks in the save payload', () => {
    const task = makeTask();
    expect(() => parseScheduledTasksPayload([task, { ...task }])).toThrow();
    expect(() =>
      parseScheduledTasksPayload(Array.from({ length: 21 }, () => makeTask()))
    ).toThrow();
    expect(parseScheduledTasksPayload([task])).toHaveLength(1);
  });
});

describe('legacy single trigger handover decision', () => {
  it.each([
    {
      title: '未迁移的纯旧应用：旧调度继续生效',
      args: {
        isPublish: true,
        legacyConfigExists: true,
        legacyConfigInRequest: true,
        newTaskSystemEffective: false
      },
      expected: { useLegacyTrigger: true, clearLegacyTrigger: false }
    },
    {
      title: '新版任务接管：旧调度清除并让位',
      args: {
        isPublish: true,
        legacyConfigExists: true,
        legacyConfigInRequest: true,
        newTaskSystemEffective: true
      },
      expected: { useLegacyTrigger: false, clearLegacyTrigger: true }
    },
    {
      title: '已完成迁移（旧配置已被清除）：旧调度不复活',
      args: {
        isPublish: true,
        legacyConfigExists: false,
        legacyConfigInRequest: true,
        newTaskSystemEffective: true
      },
      expected: { useLegacyTrigger: false, clearLegacyTrigger: false }
    },
    {
      title: '草稿保存（未发布）：不动旧调度',
      args: {
        isPublish: false,
        legacyConfigExists: true,
        legacyConfigInRequest: true,
        newTaskSystemEffective: false
      },
      expected: { useLegacyTrigger: false, clearLegacyTrigger: false }
    }
  ])('$title', ({ args, expected }) => {
    expect(resolveLegacyTriggerHandover(args)).toEqual(expected);
  });
});

describe('new task system effective state', () => {
  const appId = createEntityId();
  const teamId = createEntityId();

  beforeEach(async () => {
    await injectRepo(ScheduledTaskRepoToken).deleteByAppId({ appId });
  });

  it('does not treat an unpublished draft row as effective', async () => {
    const versionId = await createAppVersionDoc({
      appId,
      tmbId: createEntityId(),
      time: new Date('2026-01-01T00:00:00.000Z'),
      versionName: 'draft'
    }).then((version) => String(version._id));
    await injectRepo(ScheduledTaskRepoToken).replaceByVersion({
      appId,
      teamId,
      versionId,
      tasks: [makeTask()]
    });

    expect(
      await hasEffectivePublishedScheduledTasks({ appId, publishedVersionId: versionId })
    ).toBe(false);
  });

  it('treats a published enabled row as effective', async () => {
    const versionId = await createAppVersionDoc({
      appId,
      tmbId: createEntityId(),
      time: new Date('2026-01-01T00:00:00.000Z'),
      versionName: 'published'
    }).then((version) => String(version._id));
    await injectRepo(ScheduledTaskRepoToken).replaceByVersion({
      appId,
      teamId,
      versionId,
      tasks: [makeTask()]
    });
    await injectRepo(ScheduledTaskRepoToken).markVersionPublished({
      appId,
      versionId,
      now: new Date()
    });

    expect(
      await hasEffectivePublishedScheduledTasks({ appId, publishedVersionId: versionId })
    ).toBe(true);
  });
});

describe('incomplete tasks are stored with a version and only validated on publish', () => {
  const incomplete = {
    id: 'draft-1',
    name: '未填完的任务',
    enabled: true,
    rule: { type: 'daily' as const, timezone: 'Asia/Shanghai', time: '' },
    globalVariables: [],
    presetText: '',
    files: []
  };

  it('save payload validation only checks field types', () => {
    const tasks = parseScheduledTasksPayload([incomplete]);
    expect(tasks[0].rule.type === 'daily' && tasks[0].rule.time).toBe('');
  });

  it('a stored row with an incomplete rule still reads back', () => {
    const now = new Date();
    const parsed = ScheduledTaskRecordReadSchema.safeParse({
      _id: createEntityId(),
      appId: createEntityId(),
      teamId: createEntityId(),
      clientId: incomplete.id,
      name: incomplete.name,
      enabled: true,
      rule: incomplete.rule,
      versionId: createEntityId(),
      globalVariables: [],
      presetText: '',
      files: [],
      nextRunAt: null,
      createdAt: now,
      updatedAt: now
    });
    expect(parsed.success).toBe(true);
  });

  it('publish rejects the incomplete enabled task and names it', () => {
    const tasks = parseScheduledTasksPayload([incomplete]);
    expect(() => assertPublishScheduledTasks(tasks)).toThrow(/未填完的任务/);
  });
});

describe('publish rejects rules that can never fire', () => {
  it('rejects an unknown timezone on a daily rule', () => {
    const task = ScheduledTaskClientItemSchema.parse(
      makeTask({
        name: '坏时区任务',
        rule: { type: 'daily' as const, timezone: 'No/SuchZone', time: '08:00' }
      })
    );
    expect(() => assertPublishScheduledTasks([task])).toThrow(/坏时区任务/);
  });

  it('rejects a hashed cron expression', () => {
    const task = ScheduledTaskClientItemSchema.parse(
      makeTask({
        name: '哈希 Cron 任务',
        rule: { type: 'cron' as const, timezone: 'UTC', cronString: 'H 9 * * *' }
      })
    );
    expect(() => assertPublishScheduledTasks([task])).toThrow(/哈希 Cron 任务/);
  });

  it('rejects out-of-range weekdays', () => {
    const task = ScheduledTaskClientItemSchema.parse(
      makeTask({
        name: '越界星期任务',
        rule: { type: 'weekly' as const, timezone: 'UTC', time: '08:00', weekdays: [8] }
      })
    );
    expect(() => assertPublishScheduledTasks([task])).toThrow(/越界星期任务/);
  });
});
