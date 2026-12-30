import { beforeEach, describe, expect, it } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ScheduledTaskRepoToken } from '@fastgpt/dal/db/repos/scheduledTask/repo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { createAppVersionDoc, deleteAppVersionDocs } from '@test/utils/appVersionFixture';
import { deleteAppDocs, findAppById, insertAppDoc, updateOneAppDoc } from '@test/utils/appFixture';
import {
  migrateScheduledTaskVersionApp,
  readScheduledTaskVersionBatchIds
} from '@/migration/tasks/4190/20261225_backfill_scheduled_task_versions/service';

const TASKS_COLLECTION_NAME = 'app_scheduled_tasks';
const LEGACY_CRON = '0 8 * * *';

const getTasksCollection = () => connectionMongo.connection.collection(TASKS_COLLECTION_NAME);

const createVersion = async ({ appId, time }: { appId: string; time: string }) =>
  String(
    (
      await createAppVersionDoc({
        appId,
        tmbId: createEntityId(),
        time: new Date(time),
        versionName: 'v-' + time
      })
    )._id
  );

/** 构造一条没有 versionId 的存量任务行（迁移前的历史数据形态）。 */
const insertUnboundTaskRow = async ({
  appId,
  teamId,
  name
}: {
  appId: string;
  teamId: string;
  name: string;
}) => {
  const rowId = new Types.ObjectId();
  await getTasksCollection().insertOne({
    _id: rowId,
    appId: new Types.ObjectId(appId),
    teamId: new Types.ObjectId(teamId),
    name,
    enabled: true,
    rule: { type: 'daily', timezone: 'Asia/Shanghai', time: '09:00' },
    globalVariables: [],
    presetText: '',
    files: [],
    isPublished: false,
    nextRunAt: null,
    createdAt: new Date(),
    updatedAt: new Date()
  });
  return String(rowId);
};

const listRows = (appId: string, versionId: string) =>
  injectRepo(ScheduledTaskRepoToken).listByAppId({ appId, versionId });

describe('migrateScheduledTaskVersionApp', () => {
  beforeEach(async () => {
    await Promise.all([
      deleteAppDocs({}),
      deleteAppVersionDocs({}),
      getTasksCollection().deleteMany({})
    ]);
  });

  it('replays an interrupted app without duplicating rows or rewriting row identity', async () => {
    const appId = '65f000000000000000000001';
    const teamId = '65f0000000000000000000a1';
    const publishedVersionId = await createVersion({
      appId,
      time: '2026-01-01T00:00:00.000Z'
    });
    const draftVersionId = await createVersion({ appId, time: '2026-01-02T00:00:00.000Z' });
    await insertAppDoc({
      _id: appId,
      teamId,
      publishedVersionId,
      scheduledTriggerConfig: {
        cronString: LEGACY_CRON,
        timezone: 'Asia/Shanghai',
        defaultPrompt: 'legacy prompt'
      }
    });
    const unboundRowId = await insertUnboundTaskRow({ appId, teamId, name: '历史任务' });

    // 第一次执行：业务事务已提交、检查点尚未保存时进程退出。
    const first = await migrateScheduledTaskVersionApp({ appId });
    expect(first.legacyMigrated).toBe(true);
    // 未绑定行按 clientId 幂等合并到已发布版本与最新版本各一份。
    expect(first.backfilled).toBe(2);

    const publishedRows = await listRows(appId, publishedVersionId);
    expect(publishedRows.map((row) => row.clientId).sort()).toEqual(
      ['legacy-row:' + unboundRowId, 'legacy-trigger:' + appId].sort()
    );
    const draftRows = await listRows(appId, draftVersionId);
    expect(draftRows.map((row) => row.clientId)).toEqual(['legacy-row:' + unboundRowId]);

    // 旧单定时器字段已清空，未绑定行已删除。
    const appDoc = await findAppById(appId);
    expect(appDoc?.scheduledTriggerConfig).toBeUndefined();
    expect(appDoc?.scheduledTriggerNextTime).toBeUndefined();
    expect(
      await getTasksCollection().countDocuments({
        appId: new Types.ObjectId(appId),
        versionId: { $exists: false }
      })
    ).toBe(0);

    // 已发布版本的任务按发布语义生效。
    expect(publishedRows.every((row) => row.isPublished)).toBe(true);
    expect(publishedRows.every((row) => row.nextRunAt !== null)).toBe(true);

    // 第二次执行（断点续跑重放）：不产生重复行，也不改写行主键与调度时间。
    const rowIdsBefore = publishedRows.map((row) => row._id);
    const nextRunAtBefore = publishedRows.map((row) => row.nextRunAt?.getTime() ?? null);
    const second = await migrateScheduledTaskVersionApp({ appId });
    expect(second.rowsRewritten).toBe(false);
    expect(second.backfilled).toBe(0);

    const replayRows = await listRows(appId, publishedVersionId);
    expect(replayRows).toHaveLength(2);
    expect(replayRows.map((row) => row._id)).toEqual(rowIdsBefore);
    expect(replayRows.map((row) => row.nextRunAt?.getTime() ?? null)).toEqual(nextRunAtBefore);
    expect(new Set(replayRows.map((row) => row.clientId)).size).toBe(2);
  });

  it('applies the version published inside the transaction instead of a stale scan pointer', async () => {
    const appId = '65f000000000000000000002';
    const teamId = '65f0000000000000000000a2';
    const oldPublishedVersionId = await createVersion({
      appId,
      time: '2026-01-01T00:00:00.000Z'
    });
    const newPublishedVersionId = await createVersion({ appId, time: '2026-01-02T00:00:00.000Z' });
    await insertAppDoc({
      _id: appId,
      teamId,
      publishedVersionId: oldPublishedVersionId,
      scheduledTriggerConfig: {
        cronString: LEGACY_CRON,
        timezone: 'Asia/Shanghai',
        defaultPrompt: 'legacy prompt'
      }
    });

    // 扫描阶段只读应用主键：发布指针不进入扫描快照。
    const batchIds = await readScheduledTaskVersionBatchIds({
      endId: appId,
      lastId: null,
      limit: 100
    });
    expect(batchIds).toContain(appId);

    // 扫描之后用户发布了新版本：迁移必须以事务内重读到的发布指针为准。
    await updateOneAppDoc({
      filter: { _id: appId },
      update: { publishedVersionId: newPublishedVersionId }
    });
    await injectRepo(ScheduledTaskRepoToken).replaceByVersion({
      appId,
      teamId,
      versionId: newPublishedVersionId,
      tasks: [
        {
          id: createEntityId(),
          name: '新版本任务',
          enabled: true,
          rule: { type: 'daily', timezone: 'Asia/Shanghai', time: '10:00' },
          globalVariables: [],
          presetText: '',
          files: []
        }
      ]
    });

    await migrateScheduledTaskVersionApp({ appId });

    // 旧单定时器落到迁移时真正生效的版本上。
    const newRows = await listRows(appId, newPublishedVersionId);
    expect(newRows.map((row) => row.clientId)).toContain('legacy-trigger:' + appId);
    // 新版本仍是生效版：不会被扫描阶段的旧指针撤下。
    expect(newRows.every((row) => row.isPublished)).toBe(true);
    expect(newRows.every((row) => row.nextRunAt !== null)).toBe(true);
    // 旧版本没有任务行，也不是生效版。
    expect(await listRows(appId, oldPublishedVersionId)).toHaveLength(0);
  });

  it('treats a dangling published pointer as no published version and keeps the content', async () => {
    const appId = '65f000000000000000000003';
    const teamId = '65f0000000000000000000a3';
    const draftVersionId = await createVersion({ appId, time: '2026-01-01T00:00:00.000Z' });
    await insertAppDoc({
      _id: appId,
      teamId,
      // 指向不存在的版本：迁移不得把它当作生效版。
      publishedVersionId: '65f000000000000000009999',
      scheduledTriggerConfig: {
        cronString: LEGACY_CRON,
        timezone: 'Asia/Shanghai',
        defaultPrompt: 'legacy prompt'
      }
    });

    const outcome = await migrateScheduledTaskVersionApp({ appId });
    expect(outcome.legacyMigrated).toBe(true);

    // 内容落在最新版本记录里，等待应用发布后生效，不会被丢弃。
    const draftRows = await listRows(appId, draftVersionId);
    expect(draftRows.map((row) => row.clientId)).toEqual(['legacy-trigger:' + appId]);
    expect(draftRows.every((row) => row.isPublished)).toBe(false);
    expect(draftRows.every((row) => row.nextRunAt === null)).toBe(true);
  });
});
