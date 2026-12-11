import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  bridgeClientSessionToDbSession,
  mongoSessionRun
} from '@fastgpt/service/common/mongo/sessionRun';
import { deleteAppsImmediate, findAppAndAllChildren } from '@fastgpt/service/core/app/controller';
import { appRecordService, AppRecordService } from '@fastgpt/service/core/app/record/service';
import { onDelAllApp } from '@fastgpt/service/support/user/team/delete/utils';
import { insertAppDoc } from '@test/utils/appFixture';

// `test/mocks/common/mongo.ts` 默认将 mongoSessionRun 降级为无事务执行；此处解除 mock 以实测真实副本集事务回滚。
vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));
vi.mock('@fastgpt/service/core/app/delete', () => ({
  addAppDeleteJob: vi.fn().mockResolvedValue(undefined)
}));

describe('appRecordService (MongoDB integration & mongoSessionRun bridge)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('participates in mongoSessionRun commit and rollback via bridgeClientSessionToDbSession', async () => {
    const tmbId = createEntityId();
    const teamId = createEntityId();
    const appId1 = createEntityId();
    const appId2 = createEntityId();

    await appRecordService.recordUsage({ appId: appId1, tmbId, teamId });
    await appRecordService.recordUsage({ appId: appId2, tmbId, teamId });

    await expect(
      mongoSessionRun(async (session) => {
        const tx = bridgeClientSessionToDbSession(session, 'main');
        const deleted = await appRecordService.deleteByMemberAndApp({
          tmbId,
          appId: appId1,
          tx
        });
        expect(deleted).toBe(1);
        expect(
          (await appRecordService.findRecentByMember({ tmbId, tx })).map((item) => item.appId)
        ).toEqual([appId2]);
        throw new Error('rollback bridged delete');
      })
    ).rejects.toThrow('rollback bridged delete');

    const afterRollback = await appRecordService.findRecentByMember({ tmbId });
    expect(afterRollback.map((item) => item.appId).sort()).toEqual([appId1, appId2].sort());

    await mongoSessionRun(async (session) => {
      const tx = bridgeClientSessionToDbSession(session, 'main');
      const deleted = await appRecordService.deleteByMemberAndApp({
        tmbId,
        appId: appId1,
        tx
      });
      expect(deleted).toBe(1);
    });

    expect(
      (await appRecordService.findRecentByMember({ tmbId })).map((item) => item.appId)
    ).toEqual([appId2]);
  });

  it('silently logs invalid ID input in recordUsage without throwing', async () => {
    const errorLogger = vi.fn();
    const serviceWithSpyLogger = new AppRecordService({
      logger: { error: errorLogger }
    });

    await expect(
      serviceWithSpyLogger.recordUsage({
        appId: 'invalid-app-id',
        tmbId: createEntityId(),
        teamId: createEntityId()
      })
    ).resolves.toBeUndefined();

    expect(errorLogger).toHaveBeenCalledTimes(1);
    expect(errorLogger.mock.calls[0]?.[0]).toBe('Failed to record app usage');
  });

  it('deletes app_records atomically inside deleteAppsImmediate with mongoSessionRun rollback protection', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const otherTmbId = createEntityId();

    const app = await insertAppDoc({
      name: 'App For Record Cleanup',
      teamId,
      tmbId,
      type: AppTypeEnum.simple
    });
    const appId = String(app._id);

    await appRecordService.recordUsage({ appId, tmbId, teamId });
    await appRecordService.recordUsage({ appId, tmbId: otherTmbId, teamId });

    await expect(
      mongoSessionRun(async (session) => {
        await deleteAppsImmediate({ teamId, appIds: [appId], session });
        expect(
          await appRecordService.findRecentByMember({
            tmbId,
            tx: bridgeClientSessionToDbSession(session, 'main')
          })
        ).toEqual([]);
        throw new Error('abort deleteAppsImmediate');
      })
    ).rejects.toThrow('abort deleteAppsImmediate');

    expect((await appRecordService.findRecentByMember({ tmbId })).map((r) => r.appId)).toEqual([
      appId
    ]);
    expect(
      (await appRecordService.findRecentByMember({ tmbId: otherTmbId })).map((r) => r.appId)
    ).toEqual([appId]);

    await mongoSessionRun(async (session) => {
      await deleteAppsImmediate({ teamId, appIds: [appId], session });
    });

    expect(await appRecordService.findRecentByMember({ tmbId })).toEqual([]);
    expect(await appRecordService.findRecentByMember({ tmbId: otherTmbId })).toEqual([]);
  });

  it('cleans app_records across findAppAndAllChildren and onDelAllApp without ObjectId filtering regression', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();

    const folder = await insertAppDoc({
      name: 'Folder',
      teamId,
      tmbId,
      type: AppTypeEnum.folder
    });
    const childApp = await insertAppDoc({
      name: 'Child App',
      teamId,
      tmbId,
      parentId: folder._id,
      type: AppTypeEnum.simple
    });
    const standaloneApp = await insertAppDoc({
      name: 'Standalone App',
      teamId,
      tmbId,
      type: AppTypeEnum.simple
    });

    const folderId = String(folder._id);
    const childId = String(childApp._id);
    const standaloneId = String(standaloneApp._id);

    await appRecordService.recordUsage({ appId: folderId, tmbId, teamId });
    await appRecordService.recordUsage({ appId: childId, tmbId, teamId });
    await appRecordService.recordUsage({ appId: standaloneId, tmbId, teamId });

    // 1. 验证 findAppAndAllChildren 返回可序列化 string _id，传入 deleteAppsImmediate 彻底清理父子应用记录
    const treeApps = await findAppAndAllChildren({
      teamId,
      appId: folderId,
      fields: '_id type avatar'
    });
    expect(treeApps.every((item) => typeof item._id === 'string')).toBe(true);
    await mongoSessionRun(async (session) => {
      await deleteAppsImmediate({
        teamId,
        appIds: treeApps.map((item) => item._id),
        session
      });
    });
    expect((await appRecordService.findRecentByMember({ tmbId })).map((r) => r.appId)).toEqual([
      standaloneId
    ]);

    // 2. 验证团队注销 onDelAllApp 同样彻底清理团队下剩余应用使用记录
    await onDelAllApp(teamId);
    expect(await appRecordService.findRecentByMember({ tmbId })).toEqual([]);
  });
});
