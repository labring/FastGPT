import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Types } from 'mongoose';
import { createContractBackends, type ContractBackendContext } from '@fastgpt/dal/testing';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '../../../../db/container';
import { ScheduledTaskRepoToken } from '../../../../db/repos/scheduledTask/repo';
import { scheduledTaskMongoCollection } from '../../../../db/repos/scheduledTask/mongo/schema';
import {
  SCHEDULED_TASK_OCEANBASE_DDL,
  ScheduledTaskTableName
} from '../../../../db/repos/scheduledTask/oceanbase/table';
import type { ScheduledTaskVersionWriteInput } from '../../../../db/repos/scheduledTask/repo.type';

const makeTask = (
  overrides: Partial<ScheduledTaskVersionWriteInput> = {}
): ScheduledTaskVersionWriteInput => ({
  id: createEntityId(),
  name: '每日巡检',
  enabled: true,
  rule: { type: 'daily', timezone: 'UTC', time: '08:00' },
  globalVariables: [],
  presetText: '',
  files: [],
  ...overrides
});

describe.each(
  createContractBackends({
    mongoCollections: [scheduledTaskMongoCollection],
    oceanBaseTables: [ScheduledTaskTableName],
    oceanBaseDdls: [SCHEDULED_TASK_OCEANBASE_DDL]
  })
)('ScheduledTask repository ($name)', (backend) => {
  let ctx: ContractBackendContext;
  const repo = injectRepo(ScheduledTaskRepoToken);

  beforeAll(async () => {
    ctx = await backend.setup();
  }, 60_000);

  beforeEach(async () => {
    await ctx.clearAll();
  });

  afterAll(async () => {
    await backend.teardown();
  }, 60_000);

  it('replaceByVersion writes version-scoped dormant rows and swaps the version content wholesale', async () => {
    const appId = createEntityId();
    const teamId = createEntityId();
    const versionA = createEntityId();
    const versionB = createEntityId();

    const first = makeTask();
    expect(
      await repo.replaceByVersion({ appId, teamId, versionId: versionA, tasks: [first] })
    ).toBe(1);

    const rowsA = await repo.listByAppId({ appId });
    expect(rowsA).toHaveLength(1);
    expect(rowsA[0]).toMatchObject({
      clientId: first.id,
      name: first.name,
      enabled: true,
      versionId: versionA,
      isPublished: false,
      nextRunAt: null
    });

    // 整体替换：新列表覆盖旧行，clientId 由客户端 ID 保持稳定。
    const second = makeTask({ enabled: false, name: '周报生成' });
    expect(
      await repo.replaceByVersion({ appId, teamId, versionId: versionA, tasks: [second] })
    ).toBe(1);
    const rowsAfterReplace = await repo.listByAppId({ appId });
    expect(rowsAfterReplace).toHaveLength(1);
    expect(rowsAfterReplace[0]).toMatchObject({ clientId: second.id, enabled: false });

    // 不同版本互不影响；版本过滤读取正确。
    await repo.replaceByVersion({ appId, teamId, versionId: versionB, tasks: [first] });
    expect(await repo.listByAppId({ appId })).toHaveLength(2);
    expect(await repo.listByAppId({ appId, versionId: versionA })).toMatchObject([
      { clientId: second.id }
    ]);
    expect(await repo.listByAppId({ appId, versionId: versionB })).toMatchObject([
      { clientId: first.id }
    ]);
    expect(new Set(await repo.listVersionIdsWithData({ appId }))).toEqual(
      new Set([versionA, versionB])
    );

    // 显式空列表清空该版本行。
    expect(await repo.replaceByVersion({ appId, teamId, versionId: versionB, tasks: [] })).toBe(0);
    expect(await repo.listByAppId({ appId, versionId: versionB })).toHaveLength(0);
  });

  it('cloneVersion copies rows to the target version as dormant rows', async () => {
    const appId = createEntityId();
    const teamId = createEntityId();
    const from = createEntityId();
    const to = createEntityId();
    const tasks = [makeTask(), makeTask({ enabled: false, name: '备任务' })];
    await repo.replaceByVersion({ appId, teamId, versionId: from, tasks });

    expect(await repo.cloneVersion({ appId, fromVersionId: from, toVersionId: to })).toBe(2);

    const cloned = await repo.listByAppId({ appId, versionId: to });
    expect(cloned.map((row) => row.clientId)).toEqual(tasks.map((task) => task.id));
    expect(cloned).toMatchObject([
      { enabled: true, isPublished: false, nextRunAt: null },
      { enabled: false, isPublished: false, nextRunAt: null }
    ]);

    // 空源版本克隆为 0，不产生行。
    expect(
      await repo.cloneVersion({ appId, fromVersionId: createEntityId(), toVersionId: to })
    ).toBe(0);
    expect(await repo.listByAppId({ appId, versionId: to })).toHaveLength(2);
  });

  it('markVersionPublished publishes enabled rows of the target version and retracts every other version', async () => {
    const appId = createEntityId();
    const teamId = createEntityId();
    const publishedVersion = createEntityId();
    const otherVersion = createEntityId();

    const daily = makeTask();
    const disabled = makeTask({ enabled: false, name: '停用任务' });
    await repo.replaceByVersion({
      appId,
      teamId,
      versionId: publishedVersion,
      tasks: [daily, disabled]
    });
    const otherTask = makeTask();
    await repo.replaceByVersion({ appId, teamId, versionId: otherVersion, tasks: [otherTask] });

    const now = new Date();
    await repo.markVersionPublished({ appId, versionId: publishedVersion, now });

    const publishedRows = await repo.listByAppId({ appId, versionId: publishedVersion });
    const byClientId = new Map(publishedRows.map((row) => [row.clientId, row]));
    expect(byClientId.get(daily.id)).toMatchObject({ enabled: true, isPublished: true });
    expect(byClientId.get(daily.id)!.nextRunAt!.getTime()).toBeGreaterThan(now.getTime());
    expect(byClientId.get(disabled.id)).toMatchObject({
      enabled: false,
      isPublished: false,
      nextRunAt: null
    });
    const otherRows = await repo.listByAppId({ appId, versionId: otherVersion });
    expect(otherRows).toMatchObject([{ isPublished: false, nextRunAt: null }]);
  });

  it('listDue and claimDue only touch published enabled rows', async () => {
    const appId = createEntityId();
    const teamId = createEntityId();
    const versionId = createEntityId();
    const published = makeTask();
    const disabled = makeTask({ enabled: false, name: '停用任务' });
    await repo.replaceByVersion({ appId, teamId, versionId, tasks: [published, disabled] });

    const now = new Date();
    await repo.markVersionPublished({ appId, versionId, now });

    // 直接插入一条「启用但未发布」的行，验证 isPublished 门槛（跨引擎原始行结构按方言区分）。
    const rawUnpublishedId = createEntityId();
    const pastRun = new Date(now.getTime() - 60_000);
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: 'app_scheduled_tasks',
            row: {
              _id: new Types.ObjectId(rawUnpublishedId),
              appId: new Types.ObjectId(appId),
              teamId: new Types.ObjectId(teamId),
              clientId: createEntityId(),
              name: '未发布启用任务',
              enabled: true,
              rule: { type: 'daily', timezone: 'UTC', time: '08:00' },
              versionId,
              isPublished: false,
              globalVariables: [],
              presetText: '',
              files: [],
              nextRunAt: pastRun,
              createdAt: now,
              updatedAt: now
            }
          }
        : {
            table: ScheduledTaskTableName,
            row: {
              _id: rawUnpublishedId,
              app_id: appId,
              team_id: teamId,
              client_id: createEntityId(),
              name: '未发布启用任务',
              enabled: 1,
              rule_json: JSON.stringify({ type: 'daily', timezone: 'UTC', time: '08:00' }),
              version_id: versionId,
              is_published: 0,
              global_variables_json: '[]',
              preset_text: '',
              files_json: '[]',
              next_run_at: pastRun,
              created_at: now,
              updated_at: now
            }
          }
    );

    // 到期扫描只含已发布启用行（停用行与未发布启用行均被排除）。
    const dueRows = await repo.listByAppId({ appId });
    const dueNow = new Date(
      Math.max(...dueRows.map((row) => row.nextRunAt?.getTime() ?? 0)) + 60_000
    );
    const due = await repo.listDue({ now: dueNow });
    expect(due.map((row) => row.clientId)).toEqual([published.id]);
    expect(due).toMatchObject([{ isPublished: true, enabled: true }]);

    const slot = due[0]!.nextRunAt!;
    expect(
      await repo.claimDue({
        id: due[0]!._id,
        expectedNextTime: slot,
        nextRunAt: null,
        disable: true
      })
    ).toBe(true);

    // 任务领取后已停用，且已发布的槽位被推进，再次领取失败。
    expect(
      await repo.claimDue({
        id: due[0]!._id,
        expectedNextTime: slot,
        nextRunAt: null
      })
    ).toBe(false);

    // 未发布启用行不能被 claim（isPublished 门槛）。
    expect(
      await repo.claimDue({
        id: rawUnpublishedId,
        expectedNextTime: pastRun,
        nextRunAt: null
      })
    ).toBe(false);
  });

  it('isolates rows whose versionId is not a valid entity id instead of failing the whole read', async () => {
    const appId = createEntityId();
    const teamId = createEntityId();
    const versionId = createEntityId();
    await repo.replaceByVersion({ appId, teamId, versionId, tasks: [makeTask()] });

    // 手工写入一条 versionId 不是实体 ID 的脏行：读路径必须只隔离该行，其余行照常返回。
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: 'app_scheduled_tasks',
            row: {
              _id: new Types.ObjectId(createEntityId()),
              appId: new Types.ObjectId(appId),
              teamId: new Types.ObjectId(teamId),
              clientId: createEntityId(),
              name: '脏版本行',
              enabled: true,
              rule: { type: 'daily', timezone: 'UTC', time: '08:00' },
              versionId: 'not-an-entity-id',
              isPublished: false,
              globalVariables: [],
              presetText: '',
              files: [],
              nextRunAt: null,
              createdAt: new Date(),
              updatedAt: new Date()
            }
          }
        : {
            table: ScheduledTaskTableName,
            row: {
              _id: createEntityId(),
              app_id: appId,
              team_id: teamId,
              client_id: createEntityId(),
              name: '脏版本行',
              enabled: 1,
              rule_json: JSON.stringify({ type: 'daily', timezone: 'UTC', time: '08:00' }),
              version_id: 'not-an-entity-id',
              is_published: 0,
              global_variables_json: '[]',
              preset_text: '',
              files_json: '[]',
              next_run_at: null,
              created_at: new Date(),
              updated_at: new Date()
            }
          }
    );

    const rows = await repo.listByAppId({ appId });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.versionId).toBe(versionId);
  });

  it('deleteByAppId removes every row of the app', async () => {
    const appId = createEntityId();
    const teamId = createEntityId();
    await repo.replaceByVersion({
      appId,
      teamId,
      versionId: createEntityId(),
      tasks: [makeTask(), makeTask()]
    });
    expect(await repo.countByAppId({ appId })).toBe(2);
    expect(await repo.deleteByAppId({ appId })).toBe(2);
    expect(await repo.countByAppId({ appId })).toBe(0);
  });
});
